import {
  All,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator.js';
import { Roles, WorkspaceIdParam } from '../../common/decorators/roles.decorator.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { SWAGGER_BEARER_AUTH } from '../../common/swagger/api-workspace-header.decorator.js';
import { ProblemDetailsDto } from '../../common/swagger/problem-details.dto.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';
import { UpdateSandboxConfigDto } from './dto/update-sandbox-config.dto.js';
import {
  SANDBOX_MODES,
  type SandboxConfig,
  type SandboxRecordedRequest,
  SandboxService,
} from './sandbox.service.js';

function extractRawBody(req: Request & { rawBody?: Buffer }): string {
  if (req.rawBody !== undefined && req.rawBody.length > 0) {
    return req.rawBody.toString('utf8');
  }
  const body: unknown = req.body;
  if (typeof body === 'string') {
    return body;
  }
  if (typeof body === 'object' && body !== null && Object.keys(body).length > 0) {
    return JSON.stringify(body);
  }
  return '';
}

@ApiTags('Sandbox')
@Controller('sandbox/sink')
@WorkspaceIdParam('workspaceId')
export class SandboxController {
  readonly #sandboxService: SandboxService;

  constructor(sandboxService: SandboxService) {
    this.#sandboxService = sandboxService;
  }

  @Get(':workspaceId/config')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.VIEWER)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH)
  @ApiOperation({ summary: 'Get the workspace sandbox sink simulation mode' })
  @ApiOkResponse({ description: 'Current sandbox configuration' })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  async getConfig(@Param('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<SandboxConfig> {
    return this.#sandboxService.getConfig(workspaceId);
  }

  @Patch(':workspaceId/config')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH)
  @ApiOperation({ summary: 'Set the workspace sandbox sink simulation mode (expires after 24h)' })
  @ApiOkResponse({ description: 'Updated sandbox configuration' })
  @ApiResponse({ status: 400, description: 'Validation error', type: ProblemDetailsDto })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  async updateConfig(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: UpdateSandboxConfigDto,
  ): Promise<SandboxConfig> {
    return this.#sandboxService.updateConfig(workspaceId, dto.mode);
  }

  @Get(':workspaceId/requests')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.VIEWER)
  @ApiBearerAuth(SWAGGER_BEARER_AUTH)
  @ApiOperation({ summary: 'Inspect the last 20 requests received by the workspace sandbox sink' })
  @ApiOkResponse({ description: '{ data: [...] } most recent first: id, receivedAt, statusCode, headers, body' })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  async listRequests(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<{ readonly data: readonly SandboxRecordedRequest[] }> {
    return { data: await this.#sandboxService.listRequests(workspaceId) };
  }

  @All(':workspaceId')
  @Public()
  @ApiOperation({
    summary: 'Built-in echo receiver for testing webhook delivery, retries, timeouts and the DLQ',
  })
  @ApiQuery({
    name: 'simulate',
    required: false,
    enum: SANDBOX_MODES,
    description: 'Per-request override of the workspace sandbox mode',
  })
  @ApiOkResponse({ description: "Simulated response: ?simulate= if given, else the workspace mode ('200' default)" })
  @ApiResponse({ status: 404, description: 'Workspace not found', type: ProblemDetailsDto })
  async receive(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Req() req: Request & { rawBody?: Buffer },
    @Res() res: Response,
    pathMode?: string,
  ): Promise<void> {
    const abort = new AbortController();
    res.once('close', () => abort.abort());

    const plan = await this.#sandboxService.receive(workspaceId, {
      method: req.method,
      headers: req.headers,
      body: extractRawBody(req),
      simulate: pathMode ?? (typeof req.query['simulate'] === 'string' ? req.query['simulate'] : undefined),
      signal: abort.signal,
    });

    if (res.writableEnded || res.destroyed) {
      return;
    }
    for (const [name, value] of Object.entries(plan.headers)) {
      res.setHeader(name, value);
    }
    res.status(plan.status).json(plan.body);
  }

  // Declared after the `config` and `requests` routes so `:mode` never shadows them.
  @All(':workspaceId/:mode')
  @Public()
  @ApiOperation({ summary: 'Echo sink with the response mode fixed by the path (200, 500, 429, timeout)' })
  async receiveWithMode(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('mode') mode: string,
    @Req() req: Request & { rawBody?: Buffer },
    @Res() res: Response,
  ): Promise<void> {
    await this.receive(workspaceId, req, res, mode);
  }
}
