import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTx } from './tenant-context.js';
import { __clearPriceCache, lookupPrice } from './usage-pricing.js';

const queryRaw = vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
  const sql = parts.map((part, index) => (index === 0 ? part : `$${index}${part}`)).join('');
  return (await db.query(sql, values)).rows;
});
const tx = { $queryRaw: queryRaw } as unknown as TenantTx;
let db: PGlite;

beforeAll(async () => {
  db = await PGlite.create();
  await db.exec(`
    CREATE TYPE "ProviderKind" AS ENUM ('OPENAI');
    CREATE TABLE model_prices (
      provider "ProviderKind" NOT NULL,
      model TEXT NOT NULL,
      input_per_mtok DECIMAL(18, 6),
      output_per_mtok DECIMAL(18, 6),
      cached_per_mtok DECIMAL(18, 6),
      embedding_per_mtok DECIMAL(18, 6),
      effective_from TIMESTAMPTZ(3) NOT NULL,
      UNIQUE (provider, model, effective_from)
    );
    INSERT INTO model_prices (provider, model, input_per_mtok, effective_from) VALUES
      ('OPENAI', 'example-model', 1.5, '2026-11-01T00:00:00Z'),
      ('OPENAI', 'example-model', 3, '2026-12-01T00:00:00Z'),
      ('OPENAI', 'openai:example-model', 4, '2026-12-01T00:00:00Z');
  `);
});

beforeEach(() => __clearPriceCache());

afterAll(async () => db?.close());

const beforeChange = new Date('2026-11-30T23:59:59.999Z');
const changed = new Date('2026-12-01T00:00:00Z');

describe('价目缓存按生效区间核算', () => {
  it('改价边界换用新价格，区间内复用查询结果', async () => {
    await expect(lookupPrice('openai', 'example-model', beforeChange, tx)).resolves.toEqual({
      inputPerMtok: 1.5,
    });
    await expect(lookupPrice('OPENAI', 'example-model', beforeChange, tx)).resolves.toEqual({
      inputPerMtok: 1.5,
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);

    await expect(lookupPrice('openai', 'example-model', changed, tx)).resolves.toEqual({
      inputPerMtok: 3,
    });
    await expect(
      lookupPrice('openai', 'example-model', new Date('2026-12-05T00:00:00Z'), tx),
    ).resolves.toEqual({ inputPerMtok: 3 });
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it('读取过现价之后仍能核算历史调用', async () => {
    await expect(lookupPrice('openai', 'example-model', changed, tx)).resolves.toEqual({
      inputPerMtok: 3,
    });
    await expect(lookupPrice('openai', 'example-model', beforeChange, tx)).resolves.toEqual({
      inputPerMtok: 1.5,
    });
  });

  it('带供应商前缀的价格生效后优先于裸名回退价', async () => {
    await expect(lookupPrice('openai', 'openai:example-model', beforeChange, tx)).resolves.toEqual({
      inputPerMtok: 1.5,
    });
    await expect(lookupPrice('openai', 'openai:example-model', changed, tx)).resolves.toEqual({
      inputPerMtok: 4,
    });
  });

  it('未查到价格时，下一次调用可读取刚录入的价目', async () => {
    await expect(lookupPrice('openai', 'new-model', changed, tx)).resolves.toBeNull();
    await db.query(
      'INSERT INTO model_prices (provider, model, input_per_mtok, effective_from) VALUES ($1, $2, $3, $4)',
      ['OPENAI', 'new-model', 2, changed],
    );
    await expect(lookupPrice('openai', 'new-model', changed, tx)).resolves.toEqual({
      inputPerMtok: 2,
    });
  });
});
