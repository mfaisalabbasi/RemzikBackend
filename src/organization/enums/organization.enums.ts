export enum OrganizationRole {
  ORG_ADMIN = 'ORG_ADMIN',
  ORIGINATOR = 'ORIGINATOR',
  COMPLIANCE = 'COMPLIANCE',
  FINANCE = 'FINANCE',
  VIEWER = 'VIEWER',
}

export enum OrganizationMemberStatus {
  INVITED = 'INVITED',
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
  REVOKED = 'REVOKED',
}

export enum OrganizationVerificationStatus {
  UNVERIFIED = 'UNVERIFIED',
  PENDING_REVIEW = 'PENDING_REVIEW',
  VERIFIED = 'VERIFIED',
  REJECTED = 'REJECTED',
  SUSPENDED = 'SUSPENDED',
}
