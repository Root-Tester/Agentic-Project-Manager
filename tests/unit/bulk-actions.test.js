import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccountAuth } from '../../backend/src/api/account-auth.js';
import { openSqliteDatabase } from '../../backend/src/storage/sqlite/database.js';
import { WorkspaceRepository } from '../../backend/src/storage/sqlite/workspace-repository.js';
import { createWorkspaceCache } from '../../backend/src/storage/cache/workspace-cache.js';

const SECRET = 'a-test-signing-secret-that-is-long-enough-123456';

async function setup() {
  const storage = await openSqliteDatabase(':memory:');
  const repository = new WorkspaceRepository(storage.database, createWorkspaceCache());
  const accountAuth = createAccountAuth({
    repository,
    secret: SECRET
  });
  return { storage, repository, accountAuth };
}

test('bulk verify handles mass hiring of multiple pending candidates', async t => {
  const { storage, accountAuth, repository } = await setup();
  t.after(() => storage.close());

  const ownerSession = await accountAuth.registerCompany({
    email: 'hr.director@enterprise.test',
    displayName: 'HR Director',
    password: 'secure-password-123',
    companyName: 'Mass Hiring Corp',
    companyType: 'technology',
    agreeToTerms: true
  });
  const tenantId = ownerSession.company.tenantId;

  // Create team
  await repository.createTeam(tenantId, {
    teamId: 'engineering-team',
    name: 'Engineering Team',
    description: '',
    actorSubject: ownerSession.profile.sub
  });

  // Provision 3 candidates
  const emp1 = await accountAuth.provisionEmployee({
    displayName: 'Candidate Alice',
    email: 'alice@enterprise.test',
    employeeCode: 'MASS-001',
    jobTitle: 'Software developer',
    department: 'Engineering',
    experienceLevel: 'senior',
    accessRole: 'employee'
  }, tenantId, ownerSession.profile.sub);

  const emp2 = await accountAuth.provisionEmployee({
    displayName: 'Candidate Bob',
    email: 'bob@enterprise.test',
    employeeCode: 'MASS-002',
    jobTitle: 'Software developer',
    department: 'Engineering',
    experienceLevel: 'mid-level',
    accessRole: 'employee'
  }, tenantId, ownerSession.profile.sub);

  const emp3 = await accountAuth.provisionEmployee({
    displayName: 'Candidate Charlie',
    email: 'charlie@enterprise.test',
    employeeCode: 'MASS-003',
    jobTitle: 'Frontend developer',
    department: 'Engineering',
    experienceLevel: 'fresher',
    accessRole: 'employee'
  }, tenantId, ownerSession.profile.sub);

  // All 3 start as pending
  const listBefore = await repository.listEmployees(tenantId);
  const pendingBefore = listBefore.filter(e => e.verificationStatus === 'pending');
  assert.equal(pendingBefore.length, 3);

  // Bulk verify Alice and Bob with team assignment
  const verifyResult = await repository.bulkVerifyEmployees(
    tenantId,
    [emp1.employee.employeeId, emp2.employee.employeeId],
    ownerSession.profile.sub,
    'engineering-team'
  );

  assert.equal(verifyResult.verifiedCount, 2);
  assert.equal(verifyResult.errors.length, 0);

  const listAfter = await repository.listEmployees(tenantId);
  const verifiedList = listAfter.filter(e => e.verificationStatus === 'verified');
  assert.equal(verifiedList.length, 2);
  assert.ok(verifiedList.some(e => e.displayName === 'Candidate Alice'));
  assert.ok(verifiedList.some(e => e.displayName === 'Candidate Bob'));

  // Charlie remains pending
  const charlie = listAfter.find(e => e.displayName === 'Candidate Charlie');
  assert.equal(charlie.verificationStatus, 'pending');
});

test('bulk delete handles layoffs and cleans up rosters across workspaces', async t => {
  const { storage, accountAuth, repository } = await setup();
  t.after(() => storage.close());

  const ownerSession = await accountAuth.registerCompany({
    email: 'exec@layoffs.test',
    displayName: 'Executive',
    password: 'secure-exec-pass-123',
    companyName: 'Downsizing Corp',
    companyType: 'technology',
    agreeToTerms: true
  });
  const tenantId = ownerSession.company.tenantId;

  // Create workspace with roster
  await repository.createWorkspace(tenantId, 'ws-alpha', 'Project Alpha');

  const emp1 = await accountAuth.provisionEmployee({
    displayName: 'Layoff Target 1',
    email: 'layoff1@downsizing.test',
    employeeCode: 'LAY-001',
    jobTitle: 'Software developer',
    department: 'Engineering',
    experienceLevel: 'mid-level',
    accessRole: 'employee'
  }, tenantId, ownerSession.profile.sub);

  const emp2 = await accountAuth.provisionEmployee({
    displayName: 'Layoff Target 2',
    email: 'layoff2@downsizing.test',
    employeeCode: 'LAY-002',
    jobTitle: 'Software developer',
    department: 'Engineering',
    experienceLevel: 'senior',
    accessRole: 'employee'
  }, tenantId, ownerSession.profile.sub);

  const emp3 = await accountAuth.provisionEmployee({
    displayName: 'Retained Employee',
    email: 'retained@downsizing.test',
    employeeCode: 'RET-001',
    jobTitle: 'Staff Engineer',
    department: 'Engineering',
    experienceLevel: 'senior',
    accessRole: 'employee'
  }, tenantId, ownerSession.profile.sub);

  // Verify all three
  await repository.bulkVerifyEmployees(tenantId, [
    emp1.employee.employeeId,
    emp2.employee.employeeId,
    emp3.employee.employeeId
  ], ownerSession.profile.sub);

  // Set workspace roster containing all three
  await repository.setDocument(tenantId, 'ws-alpha', 'employees', [
    { Employee_ID: 'LAY-001', Employee_Name: 'Layoff Target 1' },
    { Employee_ID: 'LAY-002', Employee_Name: 'Layoff Target 2' },
    { Employee_ID: 'RET-001', Employee_Name: 'Retained Employee' }
  ]);

  // Execute bulk delete for LAY-001 and LAY-002 (layoff)
  const deleteResult = await repository.bulkDeleteEmployees(tenantId, [
    emp1.employee.employeeId,
    emp2.employee.employeeId
  ]);

  assert.equal(deleteResult.deletedCount, 2);
  assert.deepEqual(deleteResult.employeeCodes.sort(), ['LAY-001', 'LAY-002']);

  // Verify only retained employee remains in database
  const remaining = await repository.listEmployees(tenantId);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].displayName, 'Retained Employee');

  // Verify workspace roster was automatically updated
  const workspaceDocs = await repository.getDocuments(tenantId, 'ws-alpha');
  const roster = workspaceDocs.employees;
  assert.equal(roster.length, 1);
  assert.equal(roster[0].Employee_ID, 'RET-001');
});
