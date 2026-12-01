import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  readCookie,
} from '../../common/auth/cookies.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { Public } from '../../common/decorators/public.decorator.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-request.interface.js';
import { SWAGGER_BEARER_AUTH } from '../../common/swagger/api-workspace-header.decorator.js';
import { TurnstileService } from '../../common/security/turnstile.service.js';
import { ProblemDetailsDto } from '../../common/swagger/problem-details.dto.js';
import { AuthCookieService } from './auth-cookie.service.js';
import { AuthService } from './auth.service.js';
import { LoginDto } from './dto/login.dto.js';
import { RefreshTokenDto } from './dto/refresh-token.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import type { AuthTokenResponse, MeProfile, SessionStatus } from './interfaces/jwt-payload.interface.js';

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  readonly #authService: AuthService;
  readonly #cookies: AuthCookieService;
  readonly #turnstile: TurnstileService;

  constructor(authService: AuthService, cookies: AuthCookieService, turnstile: TurnstileService) {
    this.#authService = authService;
    this.#cookies = cookies;
    this.#turnstile = turnstile;
  }

  @Post('register')
  @ApiOperation({ summary: 'Register a new user account and issue initial JWT pair' })
  @ApiResponse({ status: 201, description: 'User registered and token pair issued' })
  @ApiResponse({ status: 400, description: 'Validation error or CAPTCHA verification failed', type: ProblemDetailsDto })
  @ApiResponse({ status: 409, description: 'Email already registered', type: ProblemDetailsDto })
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) res: Response,
    @Req() req: Request,
  ): Promise<AuthTokenResponse> {
    await this.#turnstile.verify(dto.turnstileToken, clientIp(req));
    const session = await this.#authService.register(dto);
    this.#cookies.setSession(res, session);
    return session;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate user credentials and issue Access/Refresh JWTs' })
  @ApiOkResponse({ description: 'Authenticated token pair and user profile' })
  @ApiResponse({ status: 401, description: 'Invalid email or password', type: ProblemDetailsDto })
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
    @Req() req: Request,
  ): Promise<AuthTokenResponse> {
    await this.#turnstile.verify(dto.turnstileToken, clientIp(req));
    const session = await this.#authService.login(dto);
    this.#cookies.setSession(res, session);
    return session;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH)
  @ApiOperation({
    summary: 'Atomically rotate Refresh token in Redis and issue a new Access/Refresh pair',
  })
  @ApiOkResponse({ description: 'Rotated token pair' })
  @ApiResponse({
    status: 401,
    description: 'Invalid, expired, or reused Refresh token',
    type: ProblemDetailsDto,
  })
  async refresh(
    @Req() req: Request,
    @Body() dto: RefreshTokenDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthTokenResponse> {
    const session = await this.#authService.refresh(
      readCookie(req, REFRESH_COOKIE_NAME) ?? bearerToken(req) ?? dto.refreshToken,
    );
    this.#cookies.setSession(res, session);
    return session;
  }

  @Post('logout')
  @Public()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH)
  @ApiOperation({
    summary: 'Revoke the Refresh session family and clear auth cookies (idempotent)',
  })
  @ApiNoContentResponse({ description: 'Session revoked and cookies cleared' })
  async logout(
    @Req() req: Request,
    @Body() dto: RefreshTokenDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.#authService.revokeByToken({
      refreshToken: readCookie(req, REFRESH_COOKIE_NAME) ?? dto.refreshToken,
      accessToken: bearerToken(req) ?? readCookie(req, ACCESS_COOKIE_NAME),
    });
    this.#cookies.clearSession(res);
  }

  @Get('session')
  @Public()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Probe the cookie session; always 200 with { authenticated } (never 401)',
  })
  @ApiOkResponse({ description: 'Session state' })
  async session(@Req() req: Request): Promise<SessionStatus> {
    return this.#authService.getSession(readCookie(req, ACCESS_COOKIE_NAME));
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  @ApiBearerAuth(SWAGGER_BEARER_AUTH)
  @ApiOperation({ summary: 'Authenticated user profile with workspace memberships' })
  @ApiOkResponse({ description: 'User profile and workspaces' })
  @ApiResponse({ status: 401, description: 'Unauthorized', type: ProblemDetailsDto })
  async me(@CurrentUser() user: AuthenticatedUser): Promise<MeProfile> {
    return this.#authService.getMe(user.userId);
  }
}

function clientIp(req: Request): string | undefined {
  const cf = req.headers['cf-connecting-ip'];
  return (typeof cf === 'string' && cf.length > 0 ? cf : undefined) ?? req.ip;
}

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  return typeof header === 'string' ? BEARER_PATTERN.exec(header.trim())?.[1] : undefined;
}
