import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { WorkspaceRole } from '../../../generated/prisma/enums.js';

export class UpdateWorkspaceMemberDto {
  @ApiProperty({
    enum: WorkspaceRole,
    enumName: 'WorkspaceRole',
    example: WorkspaceRole.ADMIN,
    description: 'New RBAC role for the member',
  })
  @IsEnum(WorkspaceRole)
  role!: WorkspaceRole;
}
