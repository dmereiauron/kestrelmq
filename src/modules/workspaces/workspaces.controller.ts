import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { Roles, WorkspaceIdParam } from '../../common/decorators/roles.decorator.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import type {
  AuthenticatedRequest,
  AuthenticatedUser,
} from '../../common/interfaces/authenticated-request.interface.js';
import { SWAGGER_BEARER_AUTH } from '../../common/swagger/api-workspace-header.decorator.js';
import { ProblemDetailsDto } from '../../common/swagger/problem-details.dto.js';
import { WorkspaceRole } from '../../generated/prisma/enums.js';
import { AddWorkspaceMemberDto } from './dto/add-workspace-member.dto.js';
import { UpdateWorkspaceMemberDto } from './dto/update-workspace-member.dto.js';
import { ApiKeysService } from './api-keys.service.js';
import { CreateApiKeyDto } from './dto/create-api-key.dto.js';
import { CreateWorkspaceDto } from './dto/create-workspace.dto.js';
import { RotateSecretDto } from './dto/rotate-secret.dto.js';
import { UpdateWorkspaceDto } from './dto/update-workspace.dto.js';
import {
  type CreatedApiKeyResponse,
  type CreatedWorkspaceResponse,
  type RotatedWebhookSecretResponse,
  type WorkspaceMemberResponse,
  type WorkspaceDetailsResponse,
  type WorkspaceResponse,
  type WorkspaceUsageResponse,
  WorkspacesService,
} from './workspaces.service.js';

@ApiTags('Workspaces')
@ApiBearerAuth(SWAGGER_BEARER_AUTH)
@Controller('workspaces')
@UseGuards(JwtAuthGuard)
@WorkspaceIdParam('id')
export class WorkspacesController {
  readonly #workspacesService: WorkspacesService;

  readonly #apiKeysService: ApiKeysService;

  constructor(workspacesService: WorkspacesService, apiKeysService: ApiKeysService) {
    this.#workspacesService = workspacesService;
    this.#apiKeysService = apiKeysService;
  }

  @Post()
  @ApiOperation({ summary: 'Create an isolated multi-tenant workspace (creator becomes OWNER)' })
  @ApiResponse({ status: 201, description: 'Workspace created with signing secret' })
  @ApiResponse({ status: 400, description: 'Validation error', type: ProblemDetailsDto })
  @ApiResponse({ status: 401, description: 'Unauthorized', type: ProblemDetailsDto })
  @ApiResponse({ status: 409, description: 'Slug already in use', type: ProblemDetailsDto })
  async createWorkspace(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateWorkspaceDto,
  ): Promise<CreatedWorkspaceResponse> {
    return this.#workspacesService.createWorkspace(user.userId, dto);
  }

  @Get(':id')
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.VIEWER)
  @ApiOperation({ summary: 'Get workspace plan, effective limits, and billing mode' })
  @ApiOkResponse({ description: 'Workspace with plan entitlements' })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  @ApiResponse({ status: 404, description: 'Workspace not found', type: ProblemDetailsDto })
  async getWorkspace(@Param('id', ParseUUIDPipe) workspaceId: string): Promise<WorkspaceDetailsResponse> {
    return this.#workspacesService.getWorkspace(workspaceId);
  }

  @Get(':id/usage')
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.VIEWER)
  @ApiOperation({
    summary: 'Get current-month delivery usage, plan limit, quota state and overage count',
  })
  @ApiOkResponse({ description: 'Monthly usage with quotaState (OK|WARNING|EXCEEDED|OVERAGE|UNLIMITED)' })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  @ApiResponse({ status: 404, description: 'Workspace not found', type: ProblemDetailsDto })
  async getWorkspaceUsage(
    @Param('id', ParseUUIDPipe) workspaceId: string,
  ): Promise<WorkspaceUsageResponse> {
    return this.#workspacesService.getWorkspaceUsage(workspaceId);
  }

  @Patch(':id')
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({
    summary: 'Update workspace name and/or plan (returns recalculated plan limits)',
  })
  @ApiOkResponse({ description: 'Updated workspace with plan entitlements' })
  @ApiResponse({ status: 400, description: 'Validation error', type: ProblemDetailsDto })
  @ApiResponse({
    status: 403,
    description: 'Forbidden (insufficient role, or plan change while BILLING_MODE=cloud)',
    type: ProblemDetailsDto,
  })
  @ApiResponse({ status: 404, description: 'Workspace not found', type: ProblemDetailsDto })
  async updateWorkspace(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Body() dto: UpdateWorkspaceDto,
  ): Promise<WorkspaceResponse> {
    return this.#workspacesService.updateWorkspace(workspaceId, dto);
  }

  @Get(':id/members')
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.VIEWER)
  @ApiOperation({ summary: 'List workspace members (membership id, user profile and role)' })
  @ApiOkResponse({ description: 'Array of members: id, workspaceId, userId, email, fullName, role, createdAt' })
  @ApiResponse({ status: 403, description: 'Forbidden (not a member of the workspace)', type: ProblemDetailsDto })
  async listMembers(
    @Param('id', ParseUUIDPipe) workspaceId: string,
  ): Promise<WorkspaceMemberResponse[]> {
    return this.#workspacesService.listMembers(workspaceId);
  }

  @Post(':id/members')
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({ summary: 'Assign a user to the workspace with an RBAC role' })
  @ApiResponse({ status: 201, description: 'Member added to workspace' })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  @ApiResponse({ status: 404, description: 'Target user not found', type: ProblemDetailsDto })
  async addMember(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Req() req: AuthenticatedRequest,
    @Body() dto: AddWorkspaceMemberDto,
  ): Promise<WorkspaceMemberResponse> {
    if (!req.memberRole) {
      throw new ForbiddenException('Missing verified workspace role');
    }
    return this.#workspacesService.addMember(workspaceId, req.memberRole, dto);
  }

  @Patch(':id/members/:memberId')
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({ summary: 'Change a member role (the sole OWNER cannot be demoted)' })
  @ApiOkResponse({ description: 'Member role updated' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden (insufficient role, or SOLE_OWNER_DEMOTION_FORBIDDEN)',
    type: ProblemDetailsDto,
  })
  @ApiResponse({ status: 404, description: 'Member not found', type: ProblemDetailsDto })
  async updateMemberRole(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateWorkspaceMemberDto,
  ): Promise<WorkspaceMemberResponse> {
    if (!req.memberRole) {
      throw new ForbiddenException('Missing verified workspace role');
    }
    return this.#workspacesService.updateMemberRole(workspaceId, memberId, req.memberRole, dto);
  }

  @Delete(':id/members/:memberId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({ summary: 'Remove a member (the sole OWNER cannot be removed)' })
  @ApiResponse({ status: 204, description: 'Member removed' })
  @ApiResponse({
    status: 403,
    description: 'Forbidden (insufficient role, or SOLE_OWNER_DEMOTION_FORBIDDEN)',
    type: ProblemDetailsDto,
  })
  @ApiResponse({ status: 404, description: 'Member not found', type: ProblemDetailsDto })
  async removeMember(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<void> {
    if (!req.memberRole) {
      throw new ForbiddenException('Missing verified workspace role');
    }
    await this.#workspacesService.removeMember(workspaceId, memberId, req.memberRole);
  }

  @Post(':id/api-keys/:keyId/revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({ summary: 'Revoke an API key (takes effect immediately; cache purged)' })
  @ApiResponse({ status: 204, description: 'API key revoked' })
  @ApiResponse({ status: 404, description: 'API key not found', type: ProblemDetailsDto })
  async revokeApiKey(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Param('keyId', ParseUUIDPipe) keyId: string,
  ): Promise<void> {
    await this.#apiKeysService.revoke(workspaceId, keyId);
  }

  @Delete(':id/api-keys/:keyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({ summary: 'Delete an API key (takes effect immediately; cache purged)' })
  @ApiResponse({ status: 204, description: 'API key deleted' })
  @ApiResponse({ status: 404, description: 'API key not found', type: ProblemDetailsDto })
  async deleteApiKey(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Param('keyId', ParseUUIDPipe) keyId: string,
  ): Promise<void> {
    await this.#apiKeysService.delete(workspaceId, keyId);
  }

  @Post(':id/api-keys')
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({ summary: 'Generate a new workspace API key (kmq_live_...)' })
  @ApiResponse({
    status: 201,
    description: 'API key generated (plaintext returned once; SHA-256 hash stored)',
  })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  async createApiKey(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Body() dto: CreateApiKeyDto,
  ): Promise<CreatedApiKeyResponse> {
    return this.#workspacesService.createApiKey(workspaceId, dto);
  }

  @Post(':id/rotate-secret')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(WorkspaceRole.OWNER, WorkspaceRole.ADMIN)
  @ApiOperation({
    summary:
      'Rotate workspace outbound webhook signing secret (whsec_...) with an optional dual-signature grace window',
  })
  @ApiOkResponse({ description: 'New outbound webhook signing secret generated' })
  @ApiResponse({ status: 403, description: 'Forbidden', type: ProblemDetailsDto })
  @ApiResponse({ status: 404, description: 'Workspace not found', type: ProblemDetailsDto })
  async rotateSecret(
    @Param('id', ParseUUIDPipe) workspaceId: string,
    @Body() dto: RotateSecretDto,
  ): Promise<RotatedWebhookSecretResponse> {
    return this.#workspacesService.rotateWebhookSecret(workspaceId, dto);
  }
}
