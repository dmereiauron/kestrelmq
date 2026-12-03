import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { EnvConfig } from '../../config/env.validation.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';
import type { JwtAccessPayload } from '../../modules/auth/interfaces/jwt-payload.interface.js';
import { ACCESS_COOKIE_NAME, readCookie } from '../auth/cookies.js';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';
import type { AuthenticatedRequest } from '../interfaces/authenticated-request.interface.js';

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

function normalizeTokenRole(role: unknown): WorkspaceRole | undefined {
  if (role === undefined) {
    return undefined;
  }
  if (role === WorkspaceRole.OWNER || role === WorkspaceRole.ADMIN || role === WorkspaceRole.VIEWER) {
    return role;
  }
  if (role === 'MEMBER') {
    return WorkspaceRole.VIEWER;
  }
  throw new UnauthorizedException('Malformed access token claims');
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  readonly #jwtService: JwtService;
  readonly #accessSecret: string;
  readonly #reflector?: Reflector;

  constructor(
    jwtService: JwtService,
    configService: ConfigService<EnvConfig, true>,
    @Optional() reflector?: Reflector,
  ) {
    this.#jwtService = jwtService;
    this.#accessSecret = configService.get('JWT_ACCESS_SECRET', { infer: true });
    this.#reflector = reflector;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (
      this.#reflector &&
      typeof context.getHandler === 'function' &&
      typeof context.getClass === 'function'
    ) {
      const isPublic = this.#reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (isPublic) {
        return true;
      }
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = request.headers.authorization;

    let token: string | undefined;
    if (typeof authHeader === 'string') {
      token = BEARER_PATTERN.exec(authHeader.trim())?.[1];
      if (!token) {
        throw new UnauthorizedException('Invalid Authorization Bearer token');
      }
    } else {
      token = readCookie(request, ACCESS_COOKIE_NAME);
      if (!token) {
        throw new UnauthorizedException('Missing Authorization Bearer token');
      }
    }

    if (token.startsWith('kmq_live_')) {
      throw new UnauthorizedException('Invalid Authorization Bearer token');
    }

    let payload: JwtAccessPayload;
    try {
      payload = await this.#jwtService.verifyAsync<JwtAccessPayload>(token, {
        secret: this.#accessSecret,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }

    if (
      payload.type !== 'access' ||
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      typeof payload.email !== 'string' ||
      payload.email.length === 0 ||
      typeof payload.sid !== 'string' ||
      payload.sid.length === 0 ||
      (payload.workspaceId !== undefined &&
        (typeof payload.workspaceId !== 'string' || payload.workspaceId.length === 0))
    ) {
      throw new UnauthorizedException('Malformed access token claims');
    }

    const tokenRole = normalizeTokenRole(payload.role);

    request.user = {
      userId: payload.sub,
      email: payload.email,
      sessionId: payload.sid,
      ...(payload.workspaceId !== undefined ? { workspaceId: payload.workspaceId } : {}),
      ...(tokenRole !== undefined ? { role: tokenRole } : {}),
    };

    return true;
  }
}
