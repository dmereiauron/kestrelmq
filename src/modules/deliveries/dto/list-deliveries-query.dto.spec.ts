import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ListDeliveriesQueryDto } from './list-deliveries-query.dto.js';

describe('ListDeliveriesQueryDto search', () => {
  it('allows omission, trims literal terms, and rejects empty, arrays, nonstrings and overlong terms', async () => {
    for (const input of [{}, { q: '  Ключ.%_\\  ' }, { q: 'x'.repeat(255) }]) {
      expect(await validate(plainToInstance(ListDeliveriesQueryDto, input))).toEqual([]);
    }
    expect(plainToInstance(ListDeliveriesQueryDto, { q: ' key ' }).q).toBe('key');
    for (const q of ['', '   ', ['one', 'two'], 42, {}, 'x'.repeat(256)]) {
      expect((await validate(plainToInstance(ListDeliveriesQueryDto, { q }))).length).toBeGreaterThan(0);
    }
  });
});
