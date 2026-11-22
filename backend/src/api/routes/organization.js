import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { COMPANY_ACCESS_ROLES, getJobCatalog } from '../../../../shared/organization/job-catalog.js';
import { ApiError } from '../errors.js';
import { createTenantAccessMiddleware } from '../middleware/tenant-access.js';
import { parseSpreadsheet } from '../../services/sheet-parser.js';

const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const EXPERIENCE_LEVELS = new Set(['fresher', 'mid-level', 'senior']);
const EMPLOYMENT_STATUSES = new Set(['working', 'on-leave', 'retired', 'fired', 'departed', 'settled']);
const ACCESS_ROLES = new Set(COMPANY_ACCESS_ROLES.map(role => role.id));
const employeeWriteRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false
});

function isTopLevelOrAdmin(req) {
  if (['owner', 'admin'].includes(req.tenant?.role)) return true;
  const profile = req.tenant?.membership?.capabilityProfile || '';
  const resp = req.tenant?.membership?.responsibility || '';
  return /executive|ceo|managing[\s_-]?director|director|owner|founder|co[\s_-]?founder|board|shareholder|investor|chairman|president/i.test(profile) ||
    /executive|ceo|managing[\s_-]?director|director|owner|founder|co[\s_-]?founder|board|shareholder|investor|chairman|president/i.test(resp);
}

function isCompanyManager(req) {
  return isTopLevelOrAdmin(req) ||
    ['owner', 'admin'].includes(req.tenant?.role) ||
    ['hr-manager', 'hr', 'manager'].includes(req.tenant?.membership?.capabilityProfile);
}

function assertCanChangeRole(req, role) {
  if (!ACCESS_ROLES.has(role)) throw new ApiError(400, 'Choose a supported company access role.');
  if (['owner', 'admin'].includes(req.tenant.role)) return;
  if (req.tenant.membership.capabilityProfile === 'hr-manager' &&
    !['hr', 'hr-manager'].includes(role)) return;
  if (req.tenant.membership.capabilityProfile === 'hr' && role === 'employee') return;
  throw new ApiError(403, 'Your company role cannot provision this access level.');
}

export function createOrganizationRouter(repository, accountAuth) {
  const router = Router({ mergeParams: true });

  router.get(
    '/company',
    createTenantAccessMiddleware(repository, { capability: 'workspace:read' }),
    async (req, res) => {
      const company = await repository.getCompany(req.tenant.id);
      if (!company) throw new ApiError(404, 'Company profile not found.');
      res.json({ company });
    }
  );

  router.get(
    '/job-catalog',
    createTenantAccessMiddleware(repository, { capability: 'people:read' }),
    async (req, res) => {
      const company = await repository.getCompany(req.tenant.id);
      const companyType = company?.companyType || 'technology';
      res.json({ companyType, departments: getJobCatalog(companyType) || [] });
    }
  );

  router.get(
    '/employees',
    createTenantAccessMiddleware(repository, { capability: 'people:read' }),
    async (req, res) => {
      const isAuthorized = isTopLevelOrAdmin(req) || isCompanyManager(req);
      const employees = await repository.listEmployees(req.tenant.id, {
        subject: req.user.subject,
        accessRole: req.tenant.membership?.capabilityProfile,
        isAuthorized
      });
      res.json({ employees });
    }
  );

  router.post(
    '/employees',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    employeeWriteRateLimiter,
    async (req, res, next) => {
      try {
        if (!accountAuth) throw new ApiError(503, 'Employee account provisioning is unavailable.');
        const role = req.body?.accessRole || 'employee';
        assertCanChangeRole(req, role);
        const company = await repository.getCompany(req.tenant.id);
        if (!company) throw new ApiError(404, 'Company profile not found.');
        const catalog = getJobCatalog(company.companyType) || [];
        const department = catalog.find(item => item.department === req.body?.department);
        if (!department || !department.titles.includes(req.body?.jobTitle)) {
          throw new ApiError(400, 'Choose a department and job title from the company catalog.');
        }
        const result = await accountAuth.provisionEmployee(
          req.body,
          req.tenant.id,
          req.user.subject
        );
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.submitted',
          targetId: result.employee.employeeId,
          details: { accessRole: role, verificationStatus: 'pending' }
        });
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json(result);
      } catch (error) {
        if (error instanceof ApiError) next(error);
        else if (error?.code === 'ERR_SQLITE_CONSTRAINT_UNIQUE' ||
          error?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          next(new ApiError(409, 'Employee email or employee ID already exists in this company.'));
        } else if (error instanceof Error &&
          /^(Employee name|Enter a valid employee|Employee ID|Job title|Department|Choose a supported)/.test(error.message)) {
          next(new ApiError(400, error.message));
        } else {
          next(error);
        }
      }
    }
  );

  router.post(
    '/employees/:employeeId/verify',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    employeeWriteRateLimiter,
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'HR manager or company administrator access is required for verification.');
        }
        if (!/^[A-Za-z0-9-]{1,64}$/.test(req.params.employeeId)) {
          throw new ApiError(400, 'Invalid employee ID.');
        }
        const employee = await repository.verifyEmployee(
          req.tenant.id,
          req.params.employeeId,
          req.user.subject,
          req.body?.teamId || ''
        );
        if (!employee) throw new ApiError(404, 'Employee not found.');
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.verified',
          targetId: req.params.employeeId,
          details: { teamId: req.body?.teamId || '' }
        });
        res.json({ employee });
      } catch (error) {
        if (error instanceof ApiError) next(error);
        else if (error instanceof Error && /^(Only pending|The selected team)/.test(error.message)) {
          next(new ApiError(400, error.message));
        } else next(error);
      }
    }
  );

  router.post(
    '/employees/bulk-verify',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    employeeWriteRateLimiter,
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'HR manager, company administrator, or executive access is required for verification.');
        }
        const { employeeIds, teamId = '' } = req.body || {};
        if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
          throw new ApiError(400, 'Provide a non-empty array of employee IDs to verify.');
        }
        const result = await repository.bulkVerifyEmployees(
          req.tenant.id,
          employeeIds,
          req.user.subject,
          teamId
        );
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employees.bulk_verified',
          details: { verifiedCount: result.verifiedCount, errors: result.errors }
        });
        res.json({ success: true, ...result });
      } catch (error) {
        if (error instanceof ApiError) next(error);
        else if (error instanceof Error && /^(The selected team)/.test(error.message)) {
          next(new ApiError(400, error.message));
        } else next(error);
      }
    }
  );

  router.post(
    '/employees/:employeeId/reject',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    employeeWriteRateLimiter,
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'HR manager or company administrator access is required for verification.');
        }
        if (!/^[A-Za-z0-9-]{1,64}$/.test(req.params.employeeId)) {
          throw new ApiError(400, 'Invalid employee ID.');
        }
        if (!await repository.rejectEmployee(req.tenant.id, req.params.employeeId, req.user.subject)) {
          throw new ApiError(404, 'Pending employee not found.');
        }
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.rejected',
          targetId: req.params.employeeId,
          details: { reason: 'HR manager review' }
        });
        res.json({ success: true });
      } catch (error) {
        if (error instanceof ApiError) next(error);
        else next(error);
      }
    }
  );

  router.put(
    '/employees/:employeeId/status',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(req.params.employeeId)) {
          throw new ApiError(400, 'Invalid employee ID.');
        }
        const employmentStatus = req.body?.employmentStatus;
        if (!EMPLOYMENT_STATUSES.has(employmentStatus)) {
          throw new ApiError(400, 'Choose working, on-leave, retired, fired, departed, or settled.');
        }
        const updated = await repository.updateEmployeeStatus(
          req.tenant.id,
          req.params.employeeId,
          employmentStatus
        );
        if (!updated) throw new ApiError(404, 'Employee not found.');
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.status_updated',
          targetId: req.params.employeeId,
          details: { employmentStatus }
        });
        res.json({ success: true });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/employees/upload-sheet',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        const { sheetData, filename = 'sheet.csv' } = req.body || {};
        if (!sheetData) {
          throw new ApiError(400, 'Provide sheetData (CSV text or base64 encoded spreadsheet).');
        }
        let data = sheetData;
        if (typeof sheetData === 'string' && sheetData.startsWith('data:')) {
          const commaIdx = sheetData.indexOf(',');
          const base64Content = commaIdx !== -1 ? sheetData.slice(commaIdx + 1) : sheetData;
          data = Buffer.from(base64Content, 'base64');
        } else if (typeof sheetData === 'string' && filename.endsWith('.xlsx')) {
          data = Buffer.from(sheetData, 'base64');
        }
        const company = await repository.getCompany(req.tenant.id);
        const catalog = company ? getJobCatalog(company.companyType) || [] : [];
        const candidates = parseSpreadsheet(data, { filename, catalog });
        res.json({ candidates, total: candidates.length });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/employees/batch-provision',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!accountAuth) throw new ApiError(503, 'Account provisioning is unavailable.');
        if (!req.body?.verified) {
          throw new ApiError(400, 'The employee roster must be verified before importing.');
        }
        const employees = req.body?.employees;
        if (!Array.isArray(employees) || employees.length === 0) {
          throw new ApiError(400, 'Provide a non-empty array of verified employees.');
        }
        const result = await accountAuth.batchProvisionEmployees(
          employees,
          req.tenant.id,
          req.user.subject
        );
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employees.batch_provisioned',
          details: { count: result.results.length, errors: result.errors.length }
        });
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json(result);
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/employees/:employeeId/reset-password',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'Company administrator or HR access is required to reset passwords.');
        }
        const result = await accountAuth.resetEmployeePassword(
          req.tenant.id,
          req.params.employeeId
        );
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.password_reset',
          targetId: req.params.employeeId,
          details: { email: result.email }
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json({ success: true, ...result });
      } catch (error) {
        next(error);
      }
    }
  );

  router.get(
    '/employees/:employeeId/handover',
    createTenantAccessMiddleware(repository, { capability: 'people:read' }),
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'Company administrator or manager access required for task handover.');
        }
        const employee = await repository.getEmployee(req.tenant.id, req.params.employeeId);
        if (!employee) throw new ApiError(404, 'Employee not found.');

        const tasks = await repository.getEmployeeTasks(req.tenant.id, employee.employeeCode);
        const allEmployees = await repository.listEmployees(req.tenant.id);
        const activeEmployees = allEmployees.filter(
          e => e.employeeId !== employee.employeeId && e.verificationStatus === 'verified' && e.employmentStatus === 'working'
        );

        res.json({
          employee,
          tasks,
          taskCount: tasks.length,
          activeEmployees
        });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/employees/:employeeId/handover/reassign',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'Company administrator or manager access required for task handover.');
        }
        const employee = await repository.getEmployee(req.tenant.id, req.params.employeeId);
        if (!employee) throw new ApiError(404, 'Employee not found.');

        const { targetEmployeeCode, specificTaskIds } = req.body || {};
        if (!targetEmployeeCode || typeof targetEmployeeCode !== 'string') {
          throw new ApiError(400, 'Target employee code is required for task reassignment.');
        }

        const reassignedCount = await repository.reassignTasks(
          req.tenant.id,
          employee.employeeCode,
          targetEmployeeCode.trim(),
          Array.isArray(specificTaskIds) ? specificTaskIds : null
        );

        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'tasks.handover_reassigned',
          targetId: req.params.employeeId,
          details: {
            fromEmployee: employee.employeeCode,
            toEmployee: targetEmployeeCode.trim(),
            reassignedCount
          }
        });

        res.json({ success: true, reassignedCount });
      } catch (error) {
        next(error);
      }
    }
  );

  router.delete(
    '/employees/:employeeId',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'Company administrator or HR access is required to delete employee accounts.');
        }
        const result = await repository.deleteEmployee(req.tenant.id, req.params.employeeId);
        if (!result) throw new ApiError(404, 'Employee not found.');

        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.deleted',
          targetId: req.params.employeeId,
          details: { employeeCode: result.employeeCode }
        });

        res.json({ success: true, deleted: result });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/employees/bulk-delete',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    employeeWriteRateLimiter,
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'Company administrator, HR manager, or executive access is required to delete employee accounts.');
        }
        const { employeeIds } = req.body || {};
        if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
          throw new ApiError(400, 'Provide a non-empty array of employee IDs to delete.');
        }
        const result = await repository.bulkDeleteEmployees(
          req.tenant.id,
          employeeIds
        );
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employees.bulk_deleted',
          details: { deletedCount: result.deletedCount, employeeCodes: result.employeeCodes }
        });
        res.json({ success: true, ...result });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/employees/:employeeId/block',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!isTopLevelOrAdmin(req) && !isCompanyManager(req)) {
          throw new ApiError(403, 'Top-level executive, owner, or administrator authorization is required to block accounts.');
        }
        const result = await repository.blockEmployee(req.tenant.id, req.params.employeeId);
        if (!result) throw new ApiError(404, 'Employee not found.');

        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.blocked',
          targetId: req.params.employeeId,
          details: { email: result.email }
        });

        res.json({ success: true, ...result });
      } catch (error) {
        next(error);
      }
    }
  );

  router.post(
    '/employees/:employeeId/unblock',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!isTopLevelOrAdmin(req) && !isCompanyManager(req)) {
          throw new ApiError(403, 'Top-level executive, owner, or administrator authorization is required to unblock accounts.');
        }
        const result = await repository.unblockEmployee(req.tenant.id, req.params.employeeId);
        if (!result) throw new ApiError(404, 'Employee not found.');

        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'employee.unblocked',
          targetId: req.params.employeeId,
          details: { email: result.email }
        });

        res.json({ success: true, ...result });
      } catch (error) {
        next(error);
      }
    }
  );

  router.get(
    '/teams',
    createTenantAccessMiddleware(repository, { capability: 'people:read' }),
    async (req, res) => {
      const teams = await repository.listTeams(req.tenant.id);
      const accessRole = req.tenant.membership.capabilityProfile;
      const visibleTeams = ['manager', 'team-leader'].includes(accessRole)
        ? teams.filter(team =>
          team.leaderSubject === req.user.subject ||
          team.memberSubjects?.includes(req.user.subject)
        )
        : teams;
      res.json({ teams: visibleTeams });
    }
  );

  router.post(
    '/teams',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'HR manager or company administrator access is required to create teams.');
        }
        const { name, description = '', leaderEmployeeId = '', workspaceId = '' } = req.body || {};
        const teamId = typeof req.body?.teamId === 'string' && req.body.teamId
          ? req.body.teamId
          : `team-${randomUUID()}`;
        if (!TEAM_ID.test(teamId)) throw new ApiError(400, 'Team ID must contain 2-128 valid characters.');
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
          throw new ApiError(400, 'Team name must contain 1-120 characters.');
        }
        if (typeof description !== 'string' || description.length > 500) {
          throw new ApiError(400, 'Team description must be at most 500 characters.');
        }
        const team = await repository.createTeam(req.tenant.id, {
          teamId,
          name: name.trim(),
          description: description.trim(),
          leaderEmployeeId,
          workspaceId,
          actorSubject: req.user.subject
        });
        if (!team) throw new ApiError(404, 'Workspace not found in this company.');
        await repository.addAuditEvent({
          tenantId: req.tenant.id,
          actorSubject: req.user.subject,
          actorName: req.user.name,
          eventType: 'team.created',
          targetId: teamId,
          details: { workspaceId: workspaceId || '' }
        });
        res.status(201).json({ team });
      } catch (error) {
        if (error instanceof ApiError) next(error);
        else if (error?.code === 'ERR_SQLITE_CONSTRAINT_UNIQUE' ||
          error?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          next(new ApiError(409, 'A team with this ID already exists.'));
        } else if (error instanceof Error &&
          error.message.startsWith('Team leader must')) {
          next(new ApiError(400, error.message));
        } else next(error);
      }
    }
  );

  router.post(
    '/teams/:teamId/members',
    createTenantAccessMiddleware(repository, { capability: 'people:write' }),
    async (req, res, next) => {
      try {
        if (!isCompanyManager(req)) {
          throw new ApiError(403, 'HR manager or company administrator access is required to organize teams.');
        }
        if (!TEAM_ID.test(req.params.teamId)) throw new ApiError(400, 'Invalid team ID.');
        const employeeId = req.body?.employeeId;
        if (typeof employeeId !== 'string' || !employeeId) {
          throw new ApiError(400, 'Employee ID is required.');
        }
        const added = await repository.assignEmployeeToTeam(
          req.tenant.id,
          req.params.teamId,
          employeeId,
          req.user.subject
        );
        if (!added) {
          const teams = await repository.listTeams(req.tenant.id);
          if (!teams.some(team => team.teamId === req.params.teamId)) {
            throw new ApiError(404, 'Team not found.');
          }
          const employees = await repository.listEmployees(req.tenant.id);
          if (!employees.some(employee =>
            employee.employeeId === employeeId &&
            employee.verificationStatus === 'verified' &&
            employee.employmentStatus === 'working'
          )) {
            throw new ApiError(400, 'Only verified, currently working employees can be assigned.');
          }
        }
        res.status(200).json({ success: true });
      } catch (error) {
        next(error);
      }
    }
  );

  router.get(
    '/organization/overview',
    createTenantAccessMiddleware(repository, { capability: 'kpi:read' }),
    async (req, res) => {
      const accessRole = req.tenant.membership.capabilityProfile;
      const overview = await repository.getOrganizationOverview(req.tenant.id, {
        subject: req.user.subject,
        accessRole
      });
      const isAllowedRole = ['owner', 'admin'].includes(req.tenant.role) ||
        ['hr-manager', 'manager', 'team-leader', 'executive', 'managing-director', 'founder', 'board-member', 'shareholder'].includes(accessRole);
      if (!isAllowedRole) {
        throw new ApiError(403, 'Company overview access is not available for this role.');
      }
      res.json({ overview });
    }
  );

  return router;
}
