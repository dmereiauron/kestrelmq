import { Controller, Get, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator.js';
import { ProblemDetailsDto } from '../../common/swagger/problem-details.dto.js';
import { type HealthCheckResponse, HealthService } from './health.service.js';

export interface LivenessResponse {
  readonly status: 'ok';
  readonly timestamp: string;
}

@ApiTags('Health')
@Public()
@Controller('health')
export class HealthController {
  readonly #healthService: HealthService;

  constructor(healthService: HealthService) {
    this.#healthService = healthService;
  }

  @Get()
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Readiness & liveness check probing PostgreSQL (SELECT 1) and Redis (PING)',
  })
  @ApiOkResponse({ description: 'PostgreSQL and Redis are healthy' })
  @ApiResponse({
    status: 503,
    description: 'One or more infrastructure dependencies are unavailable',
    type: ProblemDetailsDto,
  })
  async check(): Promise<HealthCheckResponse> {
    return this.#healthService.check();
  }

  /** Process liveness: no dependency probes, so an orchestrator never restarts a pod for a Postgres/Redis blip. */
  @Get('live')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Liveness probe (process is up; served at /health/live, outside /v1)' })
  @ApiOkResponse({ description: 'Process is alive' })
  live(): LivenessResponse {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  /** Readiness: PostgreSQL and Redis must both answer; `503` otherwise (served at /health/ready, outside /v1). */
  @Get('ready')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Readiness probe checking PostgreSQL and Redis (served at /health/ready, outside /v1)',
  })
  @ApiOkResponse({ description: 'PostgreSQL and Redis are healthy' })
  @ApiResponse({
    status: 503,
    description: 'One or more infrastructure dependencies are unavailable',
    type: ProblemDetailsDto,
  })
  async ready(): Promise<HealthCheckResponse> {
    return this.#healthService.check();
  }
}
