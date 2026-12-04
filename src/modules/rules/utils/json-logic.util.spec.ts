import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  evaluateJsonLogicCondition,
  MAX_AST_DEPTH,
  MAX_AST_OPERATOR_NODES,
  MAX_JSON_LOGIC_BYTES,
  validateJsonLogicCondition,
} from './json-logic.util.js';

describe('json-logic.util', () => {
  it('normalizes undefined, null, and {} conditions and clones valid ASTs', () => {
    expect(validateJsonLogicCondition(undefined)).toBeUndefined();
    expect(validateJsonLogicCondition(null)).toBeNull();
    expect(validateJsonLogicCondition({})).toBeNull();

    const ast = {
      and: [
        { '>=': [{ var: 'payload.amount' }, 500] },
        { in: [{ var: 'payload.tier' }, ['PRO', 'ENTERPRISE']] },
      ],
    };
    const validated = validateJsonLogicCondition(ast);
    expect(validated).toEqual(ast);
    expect(validated).not.toBe(ast);
  });

  it('rejects non-object conditions, unsupported operators, multi-key objects, and prototype pollution paths', () => {
    for (const invalid of ['true', 42, true, ['==', 1, 1]]) {
      expect(() => validateJsonLogicCondition(invalid)).toThrow(BadRequestException);
    }

    expect(() => validateJsonLogicCondition({ log: ['leak'] })).toThrow(BadRequestException);
    expect(() => validateJsonLogicCondition({ merge: [[1], [2]] })).toThrow(BadRequestException);
    expect(() => validateJsonLogicCondition({ eval: 'process.exit(1)' })).toThrow(
      BadRequestException,
    );
    expect(() =>
      validateJsonLogicCondition({ '==': [1, 1], '!=': [1, 2] }),
    ).toThrow(BadRequestException);

    // Prototype-pollution vectors across AST keys and path operators
    expect(() =>
      validateJsonLogicCondition({ '==': [{ var: '__proto__.polluted' }, true] }),
    ).toThrow(BadRequestException);
    expect(() =>
      validateJsonLogicCondition({ '==': [{ var: ['constructor.prototype.x', null] }, 1] }),
    ).toThrow(BadRequestException);
    expect(() =>
      validateJsonLogicCondition({ '==': [{ var: [{ cat: ['__pro', 'to__'] }] }, 1] }),
    ).toThrow(BadRequestException);
    expect(() => validateJsonLogicCondition({ missing: ['payload.prototype'] })).toThrow(
      BadRequestException,
    );
    expect(() =>
      validateJsonLogicCondition({ missing_some: [1, ['recipient.__proto__']] }),
    ).toThrow(BadRequestException);

    const parsedProtoKey = JSON.parse('{"__proto__": {"==": [1, 1]}}') as Record<string, unknown>;
    expect(() => validateJsonLogicCondition(parsedProtoKey)).toThrow(BadRequestException);
  });

  it('enforces max AST depth, max operator node count, and max byte size', () => {
    let deepNode: Record<string, unknown> = { '==': [1, 1] };
    for (let i = 0; i < MAX_AST_DEPTH; i += 1) {
      deepNode = { '!': [deepNode] };
    }
    expect(() => validateJsonLogicCondition(deepNode)).toThrow(BadRequestException);

    const tooManyOperators = {
      and: Array.from({ length: MAX_AST_OPERATOR_NODES }, (_, idx) => ({
        '==': [{ var: 'payload.seq' }, idx],
      })),
    };
    expect(() => validateJsonLogicCondition(tooManyOperators)).toThrow(BadRequestException);

    const oversized = {
      '==': [{ var: 'payload.blob' }, 'x'.repeat(MAX_JSON_LOGIC_BYTES + 64)],
    };
    expect(() => validateJsonLogicCondition(oversized)).toThrow(BadRequestException);
  });

  it('guards relational operators (<, <=, >, >=) against missing/null/boolean/NaN fields while preserving null equality and missing checks', () => {
    const emptyPayloadCtx = { event: 'order.paid', payload: {}, recipient: {} };

    expect(
      evaluateJsonLogicCondition({ '<': [{ var: 'payload.amount' }, 500] }, emptyPayloadCtx),
    ).toBe(false);
    expect(
      evaluateJsonLogicCondition({ '<=': [{ var: 'payload.amount' }, 0] }, emptyPayloadCtx),
    ).toBe(false);
    expect(
      evaluateJsonLogicCondition({ '>': [{ var: 'payload.amount' }, -10] }, emptyPayloadCtx),
    ).toBe(false);
    expect(
      evaluateJsonLogicCondition({ '>=': [{ var: 'payload.amount' }, 0] }, emptyPayloadCtx),
    ).toBe(false);
    expect(
      evaluateJsonLogicCondition({ '<': [-10, { var: 'payload.amount' }, 500] }, emptyPayloadCtx),
    ).toBe(false);

    // Explicit null / blank / boolean / non-numeric string operands also return false on <, <=, >, >=
    expect(
      evaluateJsonLogicCondition(
        { '<': [{ var: 'payload.amount' }, 500] },
        { event: 'order.paid', payload: { amount: null } },
      ),
    ).toBe(false);
    expect(
      evaluateJsonLogicCondition(
        { '<': [{ var: 'payload.amount' }, 500] },
        { event: 'order.paid', payload: { amount: '' } },
      ),
    ).toBe(false);
    expect(
      evaluateJsonLogicCondition(
        { '<': [{ var: 'payload.flag' }, 500] },
        { event: 'order.paid', payload: { flag: false } },
      ),
    ).toBe(false);
    expect(
      evaluateJsonLogicCondition(
        { '>=': [{ var: 'payload.amount' }, 10] },
        { event: 'order.paid', payload: { amount: 'not-a-number' } },
      ),
    ).toBe(false);

    // Explicit null equality & missing checks remain true
    expect(
      evaluateJsonLogicCondition({ '==': [{ var: 'payload.deletedAt' }, null] }, emptyPayloadCtx),
    ).toBe(true);
    expect(evaluateJsonLogicCondition({ missing: ['payload.amount'] }, emptyPayloadCtx)).toBe(
      true,
    );
    expect(
      evaluateJsonLogicCondition(
        { '!': [{ missing: ['payload.amount'] }] },
        { event: 'order.paid', payload: { amount: 0 } },
      ),
    ).toBe(true);

    // Valid numeric, numeric-string, 3-arg betweenness, and lexicographical string comparisons succeed
    expect(
      evaluateJsonLogicCondition(
        { '>=': [{ var: 'payload.amount' }, 500] },
        { event: 'order.paid', payload: { amount: 750 } },
      ),
    ).toBe(true);
    expect(
      evaluateJsonLogicCondition(
        { '>=': [{ var: 'payload.amount' }, 500] },
        { event: 'order.paid', payload: { amount: '750.25' } },
      ),
    ).toBe(true);
    expect(
      evaluateJsonLogicCondition(
        { '<=': [100, { var: 'payload.amount' }, 500] },
        { event: 'order.paid', payload: { amount: 250 } },
      ),
    ).toBe(true);
    expect(
      evaluateJsonLogicCondition(
        { '>': [{ var: 'payload.region' }, 'EU-A'] },
        { event: 'order.paid', payload: { region: 'EU-WEST' } },
      ),
    ).toBe(true);
  });
});
