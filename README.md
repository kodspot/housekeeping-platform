# Housekeeping & Facility Management Platform

Production-grade SaaS platform for modern housekeeping operations in high-demand environments such as hospitals, healthcare campuses, and large facilities.

## Overview

Facility teams often manage critical workflows across many locations, shifts, and staff members using fragmented tools. This leads to delayed issue resolution, weak accountability, inconsistent attendance records, and limited operational visibility.

This platform solves that by providing a unified, multi-tenant system for:
- QR-enabled field workflows
- Real-time attendance and shift tracking
- Cleaning verification with evidence-based records
- Maintenance ticket lifecycle management
- AI-powered analytics for operational insights

Built for real-world production use, it helps organizations run cleaner, safer, and more accountable facilities at scale.

## Why This Platform

- Designed for operational reliability in hospital-grade environments
- Supports multiple organizations and role hierarchies in a single SaaS architecture
- Combines day-to-day execution workflows with leadership-level analytics
- Emphasizes traceability, auditability, and role-based governance

## Key Features

### Multi-Tenant SaaS Foundation
- Organization-level tenant isolation
- Centralized Super Admin management across tenants
- Configurable org-level settings and feature controls

### Role-Based Operations
- Super Admin, Admin, Supervisor, and Worker role model
- Role-based access control (RBAC) across all modules
- Session-aware action boundaries for secure operations

### QR-Based Field Workflows
- QR-enabled location interactions for faster floor operations
- Practical scan-based workflows for distributed teams
- Reduced manual overhead in high-frequency cleaning rounds

### Attendance & Workforce Tracking
- Daily attendance capture and verification
- Shift-aware workflows for supervisors and staff
- Worker-level attendance insights for management

### Cleaning Verification
- Structured cleaning task verification flows
- Evidence-linked activity records
- Better accountability across floors, zones, and teams

### Maintenance Ticketing
- Ticket creation, assignment, status updates, and closure tracking
- Priority-aware handling for operational incidents
- Better coordination between housekeeping and facility management

### Analytics & AI Insights
- Dashboard-level operational analytics
- AI-assisted trend analysis and insights
- Faster decision-making for staffing and service quality improvements

### Governance & Compliance Support
- Comprehensive audit logging for critical actions
- Traceable event history for operational review
- Designed to support accountability and governance requirements

## Real-World Usage

This platform is actively used in production environments, including hospitals, where uptime, workflow clarity, and accountability are mission-critical.

In these environments, the system supports:
- Daily cleaning execution across multiple floors and units
- Supervisor-led attendance and verification workflows
- Rapid maintenance issue escalation and tracking
- Leadership reporting and analytics for service quality monitoring

## Tech Stack

- **Backend:** Node.js, Fastify
- **Database:** PostgreSQL
- **ORM/Data Access:** Prisma
- **Containerization:** Docker
- **Storage:** Cloud object storage for media/evidence files
- **Analytics:** AI-integrated analytics and insight workflows

## System Architecture (High-Level)

```text
Web Clients (Admin / Supervisor / Worker)
            |
            v
      Fastify API Layer
   (Auth, RBAC, Business Logic)
            |
   +--------+--------+
   |                 |
   v                 v
PostgreSQL        Object Storage
(tenant data)     (images/media)
   |
   v
Analytics + AI Insight Layer
```

### Architecture Summary
- Stateless API services handle authentication, authorization, and workflow orchestration
- PostgreSQL stores operational tenant data and event history
- Object storage handles media artifacts used for verification workflows
- Analytics and AI services process operational data into actionable insights

## Use Cases

- Hospital housekeeping operations
- Multi-building facility management
- Shift-based workforce monitoring
- Compliance-focused cleaning and audit workflows
- Centralized incident/ticket handling for maintenance teams

## Status

- **Production Use:** Yes (real-world hospital environment)
- **Maturity:** Production-grade SaaS platform
- **Development:** Actively developed and continuously improved

## Future Plans

- Expanded analytics playbooks and benchmarking
- Deeper AI-assisted forecasting for staffing and workload
- More configurable workflow templates by industry vertical
- Extended integrations for enterprise reporting pipelines

## Project Goals

- Improve operational transparency across facility teams
- Reduce turnaround time for cleaning and maintenance actions
- Strengthen accountability through auditable workflows
- Enable data-driven decisions with analytics and AI insights

## Contributing

Contributions are welcome. If you are exploring improvements, consider focusing on:
- Workflow UX enhancements
- Performance and scalability optimization
- Analytics/reporting depth
- Test coverage and reliability engineering

## License

Add your preferred license in a `LICENSE` file (for example: MIT, Apache-2.0, or GPL-3.0).
