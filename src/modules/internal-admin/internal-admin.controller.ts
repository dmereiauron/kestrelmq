import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { CreateInternalSessionDto } from './dto/create-internal-session.dto.js';
import { CreateInternalWorkspaceDto } from './dto/create-internal-workspace.dto.js';
import { UpdateWorkspacePlanDto } from './dto/update-workspace-plan.dto.js';
import { UpdateWorkspaceStatusDto } from './dto/update-workspace-status.dto.js';
import {
  type InternalWorkspaceCreatedResponse,
  type InternalWorkspaceMetricsResponse,
  type InternalWorkspacePlanResponse,
  type InternalWorkspaceSessionResponse,
  type InternalWorkspaceStatusResponse,
  InternalAdminService,
} from './internal-admin.service.js';
import { InternalSecretGuard } from './internal-secret.guard.js';

/**
 * Internal Admin API consumed by a control plane (e.g. `kestrelmq-cloud`). Authenticated with the shared
 * `x-internal-secret` header; not part of the public OpenAPI document and mounted outside the `/v1` prefix.
 */
@ApiExcludeController()
@Controller('internal/workspaces')
@UseGuards(InternalSecretGuard)
export class InternalAdminController {
  readonly #internalAdminService: InternalAdminService;

  constructor(internalAdminService: InternalAdminService) {
    this.#internalAdminService = internalAdminService;
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createWorkspace(
    @Body() dto: CreateInternalWorkspaceDto,
  ): Promise<InternalWorkspaceCreatedResponse> {
    return this.#internalAdminService.createWorkspace(dto);
  }

  @Post(':id/session')
  @HttpCode(HttpStatus.CREATED)
  async createSession(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Body() dto: CreateInternalSessionDto,
  ): Promise<InternalWorkspaceSessionResponse> {
    return this.#internalAdminService.createSession(workspaceId, dto);
  }

  @Patch(':id/status')
  async updateStatus(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Body() dto: UpdateWorkspaceStatusDto,
  ): Promise<InternalWorkspaceStatusResponse> {
    return this.#internalAdminService.updateStatus(workspaceId, dto);
  }

  @Patch(':id/plan')
  async updatePlan(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Body() dto: UpdateWorkspacePlanDto,
  ): Promise<InternalWorkspacePlanResponse> {
    return this.#internalAdminService.updatePlan(workspaceId, dto);
  }

  @Get(':id/metrics')
  async getMetrics(
    @Param('id', ParseUUIDPipe) workspaceId: string,
  ): Promise<InternalWorkspaceMetricsResponse> {
    return this.#internalAdminService.getMetrics(workspaceId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteWorkspace(@Param('id', ParseUUIDPipe) workspaceId: string): Promise<void> {
    await this.#internalAdminService.deleteWorkspace(workspaceId);
  }
}
