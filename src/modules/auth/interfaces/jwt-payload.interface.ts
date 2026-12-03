import type { WorkspaceRole } from '../../../generated/prisma/enums.js';

export interface JwtAccessPayload {
  readonly sub: string;
  readonly email: string;
  readonly sid: string;
  readonly jti: string;
  readonly type: 'access';
  readonly workspaceId?: string;
  readonly role?: WorkspaceRole | 'MEMBER';
}

export interface JwtRefreshPayload {
  readonly sub: string;
  readonly email: string;
  readonly sid: string;
  readonly jti: string;
  readonly type: 'refresh';
}

export interface PublicUserProfile {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly createdAt?: Date;
}

export interface AuthTokenResponse {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly user: PublicUserProfile;
}

export type SessionStatus =
  | { readonly authenticated: false }
  | {
      readonly authenticated: true;
      readonly user: { readonly id: string; readonly email: string; readonly name: string };
    };

export interface MeProfile {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly workspaces: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly role: string;
  }>;
}
