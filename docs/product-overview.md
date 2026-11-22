# Product overview

## What APM is

Agentic Project Manager (APM) is a project and team coordination tool for
companies. It brings company setup, employee onboarding, team organization,
project tasks, and delivery progress into one company environment. Optional
AI-assisted task generation can turn a milestone and team information into a
proposed task list; people review and manage the resulting work.

The hosted web application is company-first. Users can create a company
through open self-service registration and become the initial owner, or an
allowlisted platform administrator can provision the company and its initial
owner. Company leadership and HR provision employees individually or in bulk via
spreadsheet imports (fast linear XLSX/CSV parsing). The platform provides
enterprise-scale employee lifecycle tooling, including mass hiring batch
verifications with optional team assignment, bulk layoffs and account
deprovisioning with automatic workspace roster synchronization, and field-level
privacy protections that safeguard sensitive employee details from unauthorized
viewers.

## The problem it addresses

Project details, staff directories, task ownership, and progress updates are
often kept in separate tools or informal documents. That makes it harder for
company owners, HR, managers, and team members to share a consistent view of
who is working on what.

APM is designed to provide a shared, role-aware view of those workflows across the entire organization:

- **Executive & Board Governance:** Owners, founders, board members, shareholders,
  CEOs, managing directors, and top-level executives maintain high-level oversight
  across company operations and benefit from 20-hour extended sessions.
- **Human Resources & People Operations:** HR managers and HR coordinators review
  submitted candidates, perform mass hiring verifications with immediate team
  assignment, manage working/leave/deprovisioned statuses, coordinate task handover
  reassignment, and conduct bulk deprovisioning or layoffs when needed.
- **Privacy & Role-Aware Visibility:** Sensitive employee data (email, access role,
  and employment status) is automatically redacted as `[Protected]` for unauthorized
  viewers, while remaining fully visible to authorized leadership and HR.
- **Project Managers & Team Leads:** Review project delivery, oversee milestones,
  manage workspace rosters, and guide task execution.
- **Team Members & Employees:** Benefit from 15-hour persistent sessions, access
  assigned project work and discussions, update task progress, and collaborate in
  a structured, privacy-preserving environment.

## What the software does not decide

APM reports project and task information as work evidence. Its progress views
are not validated measures of individual performance, attendance, or fitness
for employment. The current software does not implement team-member complaints,
formal HR investigations, or transfer/removal case decisions. A company must
use its own fair, documented human review and employment procedures.

Optional AI-generated tasks are suggestions, not approved work instructions.
Users should check generated content for accuracy, safety, confidentiality,
and suitability before relying on or sharing it.

## Main parts of the repository

- **Hosted web app:** company accounts, employee onboarding, teams, projects,
  tasks, discussions, and role-aware progress views.
- **Hosted API:** validates authentication, tenant membership, permissions,
  and data before accessing company records.
- **CLI and release templates:** separate tools for installing and managing
  reusable project-management workflows in supported AI coding assistants.
- **Shared task and provider modules:** task data contracts and optional
  Gemini, OpenAI, and Anthropic integrations used by supported workflows.

## Intended use

Use APM to organize project work, onboard and group employees, and review
delivery information. Do not treat generated task suggestions or dashboard
metrics as the sole basis for HR, compensation, disciplinary, hiring, or
termination decisions. Do not enter sensitive personal or company information
unless the organization has approved the use of the application and any
selected AI provider for that information.

For the technology and deployment design, see
[Project architecture](./architecture.md). For setup and operational
responsibilities, see the [hosted deployment guide](./deployment/hosted-app.md)
and [security readiness guide](./security/readiness.md).
