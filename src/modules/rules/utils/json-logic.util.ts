import { BadRequestException } from '@nestjs/common';
import type { AdditionalOperation, RulesLogic } from 'json-logic-js';
import * as jsonLogicNamespace from 'json-logic-js';
import { FORBIDDEN_PATH_SEGMENTS } from '../../../common/utils/get-by-path.util.js';

export type JsonLogicCondition = Record<string, unknown> | boolean;

export const MAX_JSON_LOGIC_BYTES = 16_384;
export const MAX_AST_DEPTH = 32;
export const MAX_AST_OPERATOR_NODES = 128;

export const ALLOWED_JSON_LOGIC_OPERATORS: ReadonlySet<string> = new Set([
  '==',
  '===',
  '!=',
  '!==',
  '>',
  '>=',
  '<',
  '<=',
  '!',
  '!!',
  'and',
  'or',
  'if',
  '?:',
  'var',
  'missing',
  'missing_some',
  'in',
  'cat',
  'substr',
  '+',
  '-',
  '*',
  '/',
  '%',
  'min',
  'max',
]);

const PATH_OPERATORS: ReadonlySet<string> = new Set(['var', 'missing', 'missing_some']);

interface JsonLogicRuntime {
  apply(logic: RulesLogic<AdditionalOperation>, data?: unknown): unknown;
  truthy(value: unknown): boolean;
  add_operation(name: string, fn: (...args: unknown[]) => unknown): void;
  rm_operation?(name: string): void;
}

const jsonLogic: JsonLogicRuntime =
  typeof (jsonLogicNamespace as unknown as { apply?: unknown }).apply === 'function'
    ? (jsonLogicNamespace as unknown as JsonLogicRuntime)
    : (jsonLogicNamespace as unknown as { default: JsonLogicRuntime }).default;

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function compareRelationalPair(
  left: unknown,
  right: unknown,
  comparator: (a: number | string, b: number | string) => boolean,
): boolean {
  if (
    left === null ||
    left === undefined ||
    right === null ||
    right === undefined ||
    typeof left === 'boolean' ||
    typeof right === 'boolean' ||
    typeof left === 'object' ||
    typeof right === 'object'
  ) {
    return false;
  }

  if (typeof left === 'string' && typeof right === 'string') {
    return comparator(left, right);
  }

  const numLeft = toFiniteNumber(left);
  const numRight = toFiniteNumber(right);
  if (numLeft === null || numRight === null) {
    return false;
  }

  return comparator(numLeft, numRight);
}

// Harden relational operators so missing/null/boolean/NaN fields evaluate to false rather than coercing null -> 0.
if (typeof jsonLogic.rm_operation === 'function') {
  jsonLogic.rm_operation('log');
}
jsonLogic.add_operation('>', (a: unknown, b: unknown) =>
  compareRelationalPair(a, b, (x, y) => x > y),
);
jsonLogic.add_operation('>=', (a: unknown, b: unknown) =>
  compareRelationalPair(a, b, (x, y) => x >= y),
);
jsonLogic.add_operation('<', (a: unknown, b: unknown, c?: unknown) =>
  c === undefined
    ? compareRelationalPair(a, b, (x, y) => x < y)
    : compareRelationalPair(a, b, (x, y) => x < y) &&
      compareRelationalPair(b, c, (x, y) => x < y),
);
jsonLogic.add_operation('<=', (a: unknown, b: unknown, c?: unknown) =>
  c === undefined
    ? compareRelationalPair(a, b, (x, y) => x <= y)
    : compareRelationalPair(a, b, (x, y) => x <= y) &&
      compareRelationalPair(b, c, (x, y) => x <= y),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeVariablePath(pathCandidate: unknown, operator: string): void {
  if (typeof pathCandidate === 'number') {
    if (operator === 'var' && Number.isInteger(pathCandidate) && pathCandidate >= 0) {
      return;
    }
    throw new BadRequestException(`JsonLogic "${operator}" path must be a string`);
  }

  if (pathCandidate === null && operator === 'var') {
    return;
  }

  if (typeof pathCandidate !== 'string') {
    throw new BadRequestException(`JsonLogic "${operator}" path must be a static string`);
  }

  for (const segment of pathCandidate.split('.')) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new BadRequestException(
        `JsonLogic variable path contains forbidden segment "${segment}"`,
      );
    }
  }
}

function inspectPathOperatorArgs(operator: string, args: unknown): void {
  if (operator === 'var') {
    if (Array.isArray(args)) {
      if (args.length === 0 || args.length > 2) {
        throw new BadRequestException('JsonLogic "var" array must contain 1 or 2 arguments');
      }
      assertSafeVariablePath(args[0], 'var');
      return;
    }
    assertSafeVariablePath(args, 'var');
    return;
  }

  if (operator === 'missing') {
    if (typeof args === 'string') {
      assertSafeVariablePath(args, 'missing');
      return;
    }
    if (Array.isArray(args)) {
      for (const entry of args) {
        assertSafeVariablePath(entry, 'missing');
      }
      return;
    }
    throw new BadRequestException('JsonLogic "missing" requires a string path or array of paths');
  }

  if (operator === 'missing_some') {
    if (
      !Array.isArray(args) ||
      args.length !== 2 ||
      typeof args[0] !== 'number' ||
      !Number.isFinite(args[0]) ||
      !Array.isArray(args[1])
    ) {
      throw new BadRequestException(
        'JsonLogic "missing_some" requires [minimumCount, stringPathsArray]',
      );
    }
    for (const entry of args[1]) {
      assertSafeVariablePath(entry, 'missing_some');
    }
  }
}

interface AstInspectionState {
  operators: number;
}

export function assertSafeJsonLogicAst(
  node: unknown,
  depth = 0,
  state: AstInspectionState = { operators: 0 },
): void {
  if (depth > MAX_AST_DEPTH) {
    throw new BadRequestException('JsonLogic condition exceeds maximum nesting depth');
  }

  if (
    node === null ||
    typeof node === 'boolean' ||
    typeof node === 'string' ||
    (typeof node === 'number' && Number.isFinite(node))
  ) {
    return;
  }

  if (typeof node !== 'object') {
    throw new BadRequestException('JsonLogic condition contains an unsupported value');
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      assertSafeJsonLogicAst(item, depth + 1, state);
    }
    return;
  }

  if (!isPlainObject(node)) {
    throw new BadRequestException('JsonLogic AST nodes must be plain JSON objects');
  }

  for (const ownKey of Object.getOwnPropertyNames(node)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(ownKey)) {
      throw new BadRequestException(`JsonLogic AST contains forbidden key "${ownKey}"`);
    }
  }

  const keys = Object.keys(node);
  if (depth === 0 && keys.length === 0) {
    return;
  }

  if (keys.length !== 1) {
    throw new BadRequestException(
      'JsonLogic expression objects must contain exactly one operator key',
    );
  }

  const operator = keys[0]!;
  if (!ALLOWED_JSON_LOGIC_OPERATORS.has(operator)) {
    throw new BadRequestException(`Unsupported JsonLogic operator "${operator}"`);
  }

  state.operators += 1;
  if (state.operators > MAX_AST_OPERATOR_NODES) {
    throw new BadRequestException(
      `JsonLogic condition exceeds maximum of ${MAX_AST_OPERATOR_NODES} operator nodes`,
    );
  }

  const child = node[operator];
  if (PATH_OPERATORS.has(operator)) {
    inspectPathOperatorArgs(operator, child);
  }
  assertSafeJsonLogicAst(child, depth + 1, state);
}

/**
 * Validates and normalizes an incoming rule `condition` on create/update.
 * - `undefined` -> `undefined` (leave unchanged on PATCH)
 * - `null` or `{}` -> `null` (disable filtering)
 * - Valid JsonLogic AST -> deep JSON-cloned plain object
 */
export function validateJsonLogicCondition(
  condition: unknown,
): Record<string, unknown> | null | undefined {
  if (condition === undefined) {
    return undefined;
  }

  if (condition === null) {
    return null;
  }

  if (!isPlainObject(condition)) {
    throw new BadRequestException('condition must be a plain JSON object or null');
  }

  for (const ownKey of Object.getOwnPropertyNames(condition)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(ownKey)) {
      throw new BadRequestException(`JsonLogic AST contains forbidden key "${ownKey}"`);
    }
  }

  if (Object.keys(condition).length === 0) {
    return null;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(condition);
  } catch {
    throw new BadRequestException('JsonLogic condition must be valid serializable JSON');
  }

  if (Buffer.byteLength(serialized, 'utf8') > MAX_JSON_LOGIC_BYTES) {
    throw new BadRequestException(
      `JsonLogic condition exceeds maximum size of ${MAX_JSON_LOGIC_BYTES} bytes`,
    );
  }

  assertSafeJsonLogicAst(condition);

  return JSON.parse(serialized) as Record<string, unknown>;
}

export function toJsonLogicCondition(value: unknown): JsonLogicCondition | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (isPlainObject(value)) {
    return value;
  }
  return null;
}

function cloneSafeEvaluationData(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((entry) => cloneSafeEvaluationData(entry, seen));
  }

  const safeObj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
      continue;
    }
    if (Object.hasOwn(value, key)) {
      safeObj[key] = cloneSafeEvaluationData((value as Record<string, unknown>)[key], seen);
    }
  }
  return safeObj;
}

export function evaluateJsonLogicCondition(
  condition: JsonLogicCondition | null | undefined,
  context: Record<string, unknown>,
): boolean {
  if (condition === null || condition === undefined) {
    return true;
  }

  if (typeof condition === 'boolean') {
    return condition;
  }

  assertSafeJsonLogicAst(condition);

  if (Object.keys(condition).length === 0) {
    return true;
  }

  const safeData = cloneSafeEvaluationData(context);
  const outcome = jsonLogic.apply(condition as RulesLogic<AdditionalOperation>, safeData);
  return jsonLogic.truthy(outcome);
}
