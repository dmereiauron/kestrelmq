import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import Handlebars from 'handlebars';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { FORBIDDEN_PATH_SEGMENTS } from '../../common/utils/get-by-path.util.js';
import { IntegrationChannel } from '../../generated/prisma/enums.js';
import type { CreateTemplateDto } from './dto/create-template.dto.js';
import type { UpdateTemplateDto } from './dto/update-template.dto.js';

export interface TemplateResponse {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface TemplateSourceLike {
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string;
}

export interface EventMetadataLike {
  readonly eventId?: string;
  readonly eventName?: string;
}

export interface ResolveContentInput {
  readonly channel: IntegrationChannel;
  readonly template: TemplateSourceLike | null;
  readonly payloadTransform?: string | null;
  readonly payload: Record<string, unknown>;
  readonly recipient?: Record<string, unknown>;
  readonly eventMetadata?: EventMetadataLike;
}

export interface ResolvedNotificationContent {
  readonly subject?: string;
  readonly body: string;
  readonly html?: string;
  readonly text?: string;
}

export class TemplateResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateResolutionError';
  }
}

interface HandlebarsRuntimeContainer {
  escapeExpression: (value: unknown) => string;
}

interface HandlebarsRuntimeSpec extends TemplateSpecification {
  readonly main: (
    this: unknown,
    container: HandlebarsRuntimeContainer,
    ...rest: unknown[]
  ) => string;
}

const HANDLEBARS_RUNTIME_OPTIONS: Handlebars.RuntimeOptions = {
  allowProtoPropertiesByDefault: false,
  allowProtoMethodsByDefault: false,
};

const MAX_COMPILED_CACHE_SIZE = 500;

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  return undefined;
}

function sanitizeContextValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  }

  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeContextValue(item, seen));
  }

  const sanitized: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
      continue;
    }
    if (Object.hasOwn(value, key)) {
      sanitized[key] = sanitizeContextValue((value as Record<string, unknown>)[key], seen);
    }
  }
  return sanitized;
}

function escapeJsonStringContent(value: unknown): string {
  if (typeof value !== 'string') {
    if (value instanceof Handlebars.SafeString) {
      return value.toString();
    }
    if (value === null || value === undefined) {
      return '';
    }
    if (!value) {
      return String(value);
    }
    value = String(value);
  }

  return JSON.stringify(value).slice(1, -1);
}

function registerSafeHelpers(hb: typeof Handlebars): void {
  const coalesceHelper = (...args: unknown[]): unknown => {
    const positionalArgs = args.slice(0, -1);
    for (const candidate of positionalArgs) {
      if (candidate !== undefined && candidate !== null && candidate !== '') {
        return candidate;
      }
    }
    return '';
  };

  hb.registerHelper('default', coalesceHelper);
  hb.registerHelper('coalesce', coalesceHelper);
  hb.registerHelper('json', (...args: unknown[]): Handlebars.SafeString => {
    const positionalArgs = args.slice(0, -1);
    const rawValue = positionalArgs[0];
    const hasFallback = positionalArgs.length >= 2;
    const effective =
      rawValue !== undefined && rawValue !== null
        ? rawValue
        : hasFallback
          ? (positionalArgs[1] ?? null)
          : null;
    const serialized = JSON.stringify(effective) ?? 'null';
    return new Handlebars.SafeString(serialized);
  });
}

function createConfiguredHandlebars(mode: 'html' | 'json'): typeof Handlebars {
  const hb = Handlebars.create();
  hb.logger.log = (): void => {};
  registerSafeHelpers(hb);

  if (mode === 'json') {
    const baseTemplate = hb.template.bind(hb);
    hb.template = <T = unknown>(
      precompilation: TemplateSpecification,
    ): Handlebars.TemplateDelegate<T> => {
      const runtimeSpec = precompilation as HandlebarsRuntimeSpec;
      const originalMain = runtimeSpec.main;
      const wrappedSpec: HandlebarsRuntimeSpec = {
        ...runtimeSpec,
        main(container: HandlebarsRuntimeContainer, ...rest: unknown[]): string {
          container.escapeExpression = escapeJsonStringContent;
          return originalMain.call(this, container, ...rest);
        },
      };
      return baseTemplate<T>(wrappedSpec);
    };
  }

  return hb;
}

function buildUnifiedContext(
  payload: Record<string, unknown>,
  recipient?: Record<string, unknown>,
  eventMetadata?: EventMetadataLike,
): Record<string, unknown> {
  const sanitizedPayload = sanitizeContextValue(payload) as Record<string, unknown>;
  const unified: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

  for (const key of Object.keys(sanitizedPayload)) {
    if (Object.hasOwn(sanitizedPayload, key)) {
      unified[key] = sanitizedPayload[key];
    }
  }

  if (!Object.hasOwn(sanitizedPayload, 'payload')) {
    unified['payload'] = sanitizeContextValue(payload);
  }
  if (!Object.hasOwn(sanitizedPayload, 'recipient')) {
    unified['recipient'] = sanitizeContextValue(recipient ?? {});
  }
  if (!Object.hasOwn(sanitizedPayload, 'event')) {
    unified['event'] = eventMetadata?.eventName ?? '';
  }
  if (!Object.hasOwn(sanitizedPayload, 'eventId')) {
    unified['eventId'] = eventMetadata?.eventId ?? '';
  }

  return unified;
}

/**
 * Replaces bare empty JSON value slots produced by missing unquoted Handlebars variables
 * (e.g. `"amount": ,` or `"amount": }` outside string literals) with `null`.
 */
export function repairBareEmptyJsonSlots(rawJson: string): string {
  const chunks: string[] = [];
  const containerStack: ('{' | '[')[] = [];
  let inString = false;
  let escaped = false;
  let lastToken: ':' | '[' | ',' | 'other' | null = null;

  for (let i = 0; i < rawJson.length; i += 1) {
    const ch = rawJson[i]!;

    if (inString) {
      chunks.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        lastToken = 'other';
      }
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      chunks.push(ch);
      continue;
    }

    if (ch === '"') {
      inString = true;
      chunks.push(ch);
      continue;
    }

    const currentContainer = containerStack[containerStack.length - 1];

    if (lastToken === ':' && (ch === ',' || ch === '}')) {
      chunks.push('null');
    } else if (currentContainer === '[') {
      if (lastToken === '[' && ch === ',') {
        chunks.push('null');
      } else if (lastToken === ',' && (ch === ',' || ch === ']')) {
        chunks.push('null');
      }
    }

    chunks.push(ch);

    if (ch === '{' || ch === '[') {
      containerStack.push(ch);
      lastToken = ch === '[' ? '[' : 'other';
    } else if (ch === '}' || ch === ']') {
      containerStack.pop();
      lastToken = 'other';
    } else if (ch === ':') {
      lastToken = ':';
    } else if (ch === ',') {
      lastToken = ',';
    } else {
      lastToken = 'other';
    }
  }

  return chunks.join('');
}

@Injectable()
export class TemplatesService {
  readonly #prismaService: PrismaService;
  readonly #handlebars: typeof Handlebars;
  readonly #jsonHandlebars: typeof Handlebars;
  readonly #compiledCache = new Map<string, Handlebars.TemplateDelegate>();
  readonly #jsonCompiledCache = new Map<string, Handlebars.TemplateDelegate>();

  constructor(prismaService: PrismaService) {
    this.#prismaService = prismaService;
    this.#handlebars = createConfiguredHandlebars('html');
    this.#jsonHandlebars = createConfiguredHandlebars('json');
  }

  async createTemplate(
    workspaceId: string,
    dto: CreateTemplateDto,
  ): Promise<TemplateResponse> {
    const trimmedName = dto.name.trim();
    if (trimmedName.length === 0) {
      throw new BadRequestException('Template name must not be empty');
    }

    const normalizedSubject =
      dto.subjectTemplate !== undefined && dto.subjectTemplate !== null
        ? dto.subjectTemplate.trim()
        : null;

    if (normalizedSubject !== null && normalizedSubject.length > 0) {
      this.validateTemplateSyntax(normalizedSubject, 'subjectTemplate');
    }
    this.validateTemplateSyntax(dto.bodyTemplate, 'bodyTemplate');

    return this.#prismaService.template.create({
      data: {
        workspaceId,
        name: trimmedName,
        subjectTemplate:
          normalizedSubject !== null && normalizedSubject.length > 0 ? normalizedSubject : null,
        bodyTemplate: dto.bodyTemplate,
      },
    });
  }

  async listTemplates(workspaceId: string): Promise<TemplateResponse[]> {
    return this.#prismaService.template.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getTemplate(workspaceId: string, templateId: string): Promise<TemplateResponse> {
    const template = await this.#prismaService.template.findFirst({
      where: {
        id: templateId,
        workspaceId,
      },
    });

    if (!template) {
      throw new NotFoundException('Template not found');
    }

    return template;
  }

  async updateTemplate(
    workspaceId: string,
    templateId: string,
    dto: UpdateTemplateDto,
  ): Promise<TemplateResponse> {
    const existing = await this.#prismaService.template.findFirst({
      where: {
        id: templateId,
        workspaceId,
      },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundException('Template not found');
    }

    const updateData: {
      name?: string;
      subjectTemplate?: string | null;
      bodyTemplate?: string;
    } = {};

    if (dto.name !== undefined) {
      const trimmedName = dto.name.trim();
      if (trimmedName.length === 0) {
        throw new BadRequestException('Template name must not be empty');
      }
      updateData.name = trimmedName;
    }

    if (dto.subjectTemplate !== undefined) {
      if (dto.subjectTemplate === null || dto.subjectTemplate.trim().length === 0) {
        updateData.subjectTemplate = null;
      } else {
        const trimmedSubject = dto.subjectTemplate.trim();
        this.validateTemplateSyntax(trimmedSubject, 'subjectTemplate');
        updateData.subjectTemplate = trimmedSubject;
      }
    }

    if (dto.bodyTemplate !== undefined) {
      this.validateTemplateSyntax(dto.bodyTemplate, 'bodyTemplate');
      updateData.bodyTemplate = dto.bodyTemplate;
    }

    return this.#prismaService.template.update({
      where: { id: existing.id },
      data: updateData,
    });
  }

  async deleteTemplate(workspaceId: string, templateId: string): Promise<void> {
    const deleted = await this.#prismaService.template.deleteMany({
      where: {
        id: templateId,
        workspaceId,
      },
    });

    if (deleted.count === 0) {
      throw new NotFoundException('Template not found');
    }
  }

  validateTemplateSyntax(source: string, fieldName = 'template'): void {
    try {
      const ast = this.#handlebars.parse(source);
      this.#handlebars.precompile(ast);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : 'Syntax error';
      throw new BadRequestException(`Invalid Handlebars syntax in ${fieldName}: ${reason}`);
    }
  }

  validatePayloadTransform(
    source: string | null | undefined,
    channel?: IntegrationChannel,
  ): string | null {
    if (source === null || source === undefined) {
      return null;
    }

    const trimmed = source.trim();
    if (trimmed.length === 0) {
      return null;
    }

    let ast: hbs.AST.Program;
    try {
      ast = this.#jsonHandlebars.parse(trimmed);
      this.#jsonHandlebars.precompile(ast);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : 'Syntax error';
      throw new BadRequestException(
        `Invalid Handlebars syntax in payloadTransform: ${reason}`,
      );
    }

    if (
      channel === IntegrationChannel.WEBHOOK &&
      (trimmed.startsWith('{') || trimmed.startsWith('[')) &&
      ast.body.every((stmt) => stmt.type === 'ContentStatement')
    ) {
      try {
        JSON.parse(trimmed);
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : 'Invalid JSON';
        throw new BadRequestException(
          `Invalid static JSON in payloadTransform: ${reason}`,
        );
      }
    }

    return trimmed;
  }

  renderTemplate(source: string, variables: Record<string, unknown>): string {
    const compiled = this.#getOrCompile(source, 'html');
    const safeContext = sanitizeContextValue(variables) as Record<string, unknown>;
    return compiled(safeContext, HANDLEBARS_RUNTIME_OPTIONS);
  }

  renderJsonTemplate(source: string, variables: Record<string, unknown>): string {
    const compiled = this.#getOrCompile(source, 'json');
    const safeContext = sanitizeContextValue(variables) as Record<string, unknown>;
    return compiled(safeContext, HANDLEBARS_RUNTIME_OPTIONS);
  }

  resolveContent(input: ResolveContentInput): ResolvedNotificationContent {
    const trimmedTransform =
      input.payloadTransform !== undefined && input.payloadTransform !== null
        ? input.payloadTransform.trim()
        : '';

    const effectiveTemplate: TemplateSourceLike | null =
      trimmedTransform.length > 0
        ? {
            subjectTemplate: input.template?.subjectTemplate ?? null,
            bodyTemplate: trimmedTransform,
          }
        : input.template;

    if (effectiveTemplate !== null) {
      const unifiedContext = buildUnifiedContext(
        input.payload,
        input.recipient,
        input.eventMetadata,
      );

      const renderedSubject =
        effectiveTemplate.subjectTemplate !== null
          ? this.#getOrCompile(effectiveTemplate.subjectTemplate, 'html')(
              unifiedContext,
              HANDLEBARS_RUNTIME_OPTIONS,
            ).trim()
          : undefined;

      if (input.channel === IntegrationChannel.WEBHOOK) {
        const rawRendered = this.#getOrCompile(effectiveTemplate.bodyTemplate, 'json')(
          unifiedContext,
          HANDLEBARS_RUNTIME_OPTIONS,
        );
        const trimmedTemplateBody = effectiveTemplate.bodyTemplate.trim();
        let finalBody = rawRendered;

        if (trimmedTemplateBody.startsWith('{') || trimmedTemplateBody.startsWith('[')) {
          finalBody = repairBareEmptyJsonSlots(rawRendered);
          try {
            JSON.parse(finalBody);
          } catch (error: unknown) {
            const reason = error instanceof Error ? error.message : 'Malformed JSON output';
            throw new TemplateResolutionError(
              `Webhook JSON template rendered invalid JSON: ${reason}`,
            );
          }
        }

        return {
          ...(renderedSubject && renderedSubject.length > 0 ? { subject: renderedSubject } : {}),
          body: finalBody,
        };
      }

      const renderedBody = this.#getOrCompile(effectiveTemplate.bodyTemplate, 'html')(
        unifiedContext,
        HANDLEBARS_RUNTIME_OPTIONS,
      );

      if (input.channel === IntegrationChannel.EMAIL) {
        const effectiveSubject =
          renderedSubject && renderedSubject.length > 0
            ? renderedSubject
            : readNonEmptyString(input.payload['subject'])?.trim();

        if (!effectiveSubject) {
          throw new TemplateResolutionError(
            'Email delivery requires a non-empty subjectTemplate or payload.subject',
          );
        }

        if (renderedBody.trim().length === 0) {
          throw new TemplateResolutionError('Email template rendered an empty body');
        }

        const fallbackText = readNonEmptyString(input.payload['text']);
        return {
          subject: effectiveSubject,
          body: renderedBody,
          html: renderedBody,
          ...(fallbackText !== undefined ? { text: fallbackText } : {}),
        };
      }

      if (
        input.channel === IntegrationChannel.TELEGRAM ||
        input.channel === IntegrationChannel.SLACK
      ) {
        if (renderedBody.trim().length === 0) {
          throw new TemplateResolutionError(`${input.channel} template rendered an empty body`);
        }

        return {
          ...(renderedSubject && renderedSubject.length > 0 ? { subject: renderedSubject } : {}),
          body: renderedBody,
          text: renderedBody,
        };
      }

      return {
        ...(renderedSubject && renderedSubject.length > 0 ? { subject: renderedSubject } : {}),
        body: renderedBody,
      };
    }

    // BYOT (Bring Your Own Template) fallback when templateId and payloadTransform are null (SPEC.md §3.3 Step 5)
    const rawSubject = readNonEmptyString(input.payload['subject'])?.trim();
    const rawHtml = readNonEmptyString(input.payload['html']);
    const rawText = readNonEmptyString(input.payload['text']);

    switch (input.channel) {
      case IntegrationChannel.EMAIL: {
        if (!rawSubject) {
          throw new TemplateResolutionError(
            'BYOT Email delivery requires a non-empty payload.subject when templateId is null',
          );
        }
        if (!rawHtml && !rawText) {
          throw new TemplateResolutionError(
            'BYOT Email delivery requires payload.html or payload.text when templateId is null',
          );
        }
        return {
          subject: rawSubject,
          body: rawHtml ?? rawText!,
          ...(rawHtml !== undefined ? { html: rawHtml } : {}),
          ...(rawText !== undefined ? { text: rawText } : {}),
        };
      }
      case IntegrationChannel.TELEGRAM:
      case IntegrationChannel.SLACK: {
        if (!rawText) {
          throw new TemplateResolutionError(
            `BYOT ${input.channel} delivery requires a non-empty payload.text when templateId is null`,
          );
        }
        return {
          ...(rawSubject !== undefined ? { subject: rawSubject } : {}),
          body: rawText,
          text: rawText,
        };
      }
      case IntegrationChannel.WEBHOOK: {
        const body = rawText ?? JSON.stringify(input.payload);
        return {
          ...(rawSubject !== undefined ? { subject: rawSubject } : {}),
          body,
          ...(rawText !== undefined ? { text: rawText } : {}),
        };
      }
    }
  }

  #getOrCompile(source: string, mode: 'html' | 'json'): Handlebars.TemplateDelegate {
    const cache = mode === 'json' ? this.#jsonCompiledCache : this.#compiledCache;
    const compiler = mode === 'json' ? this.#jsonHandlebars : this.#handlebars;

    const cached = cache.get(source);
    if (cached) {
      return cached;
    }

    this.validateTemplateSyntax(source);
    const compiled = compiler.compile(source);

    if (cache.size >= MAX_COMPILED_CACHE_SIZE) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }

    cache.set(source, compiled);
    return compiled;
  }
}
