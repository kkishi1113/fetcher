/**
 * このオラクルは「1 回のリクエストの結果」を持つ: fetch が返したもの(レスポンス・通信エラー)と
 * 中断(呼び出し側の signal・タイムアウト)のタイミングから、fetcher が何を返し、何を投げるか。
 * `src/request.ts#sendRequest` とその呼び出し先(response.ts・timeout.ts)を持つ。
 *
 * 約束(law: outcome)。どの組み合わせでも、結果は次のとおり:
 * - 中断が、まだ終わっていない処理(fetch の待ち、またはボディの読み取り)に当たったら、
 *   タイムアウトなら TimeoutError(timeout の値つき)、呼び出し側なら AbortError
 * - 中断より先に fetch が失敗したら NetworkError
 * - 2xx 以外は HttpError。body は Content-Type で解析し、壊れた JSON は生のテキスト、空なら undefined
 * - 2xx は responseType(省略時は Content-Type)で解析する。壊れた JSON は ParseError(status つき)、
 *   空・空白のみ・204/205・HEAD・ボディなしは undefined。responseType: 'response' は読まずに返す
 * - エラーの method はいつも大文字。HttpError 以外のエラーは元のエラーを cause に持つ
 *
 * どうやって知るか。fetch と AbortSignal.timeout をドライバーで差し替え、レスポンス・
 * 中断のタイミング・メソッド・responseType を組み合わせて生成する。モデルは Content-Type ごとの
 * 解析方法を手で書いた表で持ち、本番の detectResponseType を使わない。
 *
 * 限界: 実ネットワーク・実タイマーは使わない。タイムアウトと呼び出し側の中断が同時に起きる場合、
 * ボディの途中までの読み取り、リクエストボディの送信は扱わない。
 */
import * as fc from 'fast-check';
import { vi } from 'vitest';
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import type { Observation } from '@tanstack/oracles';
import { createFetcher } from '../../src/index.js';

// ---- 履歴 ----------------------------------------------------------------

/** 手で分類した Content-Type。kind はこのオラクルの答え(本番のコードは見ない) */
const CONTENT_TYPES = [
  { ct: 'application/json', kind: 'json' },
  { ct: 'application/json; charset=utf-8', kind: 'json' },
  { ct: 'APPLICATION/JSON', kind: 'json' },
  { ct: 'application/problem+json', kind: 'json' },
  { ct: 'text/plain', kind: 'text' },
  { ct: 'text/html; charset=utf-8', kind: 'text' },
  { ct: 'application/xml', kind: 'text' },
  { ct: 'image/svg+xml', kind: 'text' },
  { ct: null, kind: 'text' },
  { ct: 'application/octet-stream', kind: 'blob' },
  { ct: 'image/png', kind: 'blob' },
] as const;

const BODIES = ['', '   ', '{"a":1}', '[1,2]', 'null', '0', '{broken', 'hello'] as const;

type Abort =
  | 'none'
  | 'caller-before' // 呼び出す前に中断済み
  | 'caller-during-fetch'
  | 'timeout-during-fetch'
  | 'caller-during-body'
  | 'timeout-during-body';

type Net =
  | { kind: 'network' }
  | {
      kind: 'response';
      status: number;
      contentType: number; // CONTENT_TYPES の添字
      body: string;
      nullBody: boolean;
    };

interface History {
  method: 'GET' | 'HEAD' | 'POST' | 'delete' | 'patch';
  responseType: 'json' | 'text' | 'blob' | 'arrayBuffer' | 'response' | undefined;
  timeout: number | false;
  net: Net;
  abort: Abort;
}

const netArb: fc.Arbitrary<Net> = fc.oneof(
  { weight: 1, arbitrary: fc.constant({ kind: 'network' } as const) },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('response' as const),
      status: fc.constantFrom(200, 201, 204, 205, 299, 300, 400, 404, 500, 503),
      contentType: fc.integer({ min: 0, max: CONTENT_TYPES.length - 1 }),
      body: fc.constantFrom(...BODIES),
      nullBody: fc.boolean(),
    }),
  },
);

const historyArb: fc.Arbitrary<History> = fc
  .record({
    method: fc.constantFrom('GET', 'HEAD', 'POST', 'delete', 'patch'),
    responseType: fc.constantFrom('json', 'text', 'blob', 'arrayBuffer', 'response', undefined),
    timeout: fc.constantFrom(5000, 1234, false as const),
    net: netArb,
    abort: fc.constantFrom<Abort>(
      'none',
      'caller-before',
      'caller-during-fetch',
      'timeout-during-fetch',
      'caller-during-body',
      'timeout-during-body',
    ),
  })
  // タイムアウトなし(false)でタイムアウトは起きない
  .filter((h) => !(h.timeout === false && h.abort.startsWith('timeout')));

// ---- モデル ----------------------------------------------------------------

type Outcome =
  | { kind: 'ok'; data: unknown }
  | { kind: 'response'; status: number }
  | { kind: 'HttpError'; method: string; hasCause: false; status: number; body: unknown }
  | { kind: 'ParseError'; method: string; hasCause: true; status: number }
  | { kind: 'NetworkError'; method: string; hasCause: true }
  | { kind: 'TimeoutError'; method: string; hasCause: true; timeout: number }
  | { kind: 'AbortError'; method: string; hasCause: true };

/** 204/205 はボディを持てないので、ボディなしとして扱う */
const effectiveNullBody = (net: Extract<Net, { kind: 'response' }>) =>
  net.nullBody || net.status === 204 || net.status === 205;

/** ボディを読む必要があるか(読まなければ中断は当たらない) */
function readsBody(h: History, net: Extract<Net, { kind: 'response' }>): boolean {
  if (h.method === 'HEAD' || effectiveNullBody(net)) return false;
  const ok = net.status >= 200 && net.status <= 299;
  return !(ok && h.responseType === 'response');
}

/** 種類ごとの「読んだ値」。空は undefined */
function parsedAs(kind: 'json' | 'text' | 'blob' | 'arrayBuffer', body: string, lenient: boolean) {
  if (kind === 'text') return body === '' ? undefined : body;
  if (kind === 'blob') return body === '' ? undefined : { blob: body };
  if (kind === 'arrayBuffer') return body === '' ? undefined : { bytes: body };
  if (body.trim() === '') return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return lenient ? body : PARSE_FAILED;
  }
}
const PARSE_FAILED = Symbol('parse failed');

function model(h: History): Outcome {
  const method = h.method.toUpperCase();
  const timeout = h.timeout === false ? 0 : h.timeout;
  const aborted = (): Outcome =>
    h.abort.startsWith('timeout')
      ? { kind: 'TimeoutError', method, hasCause: true, timeout }
      : { kind: 'AbortError', method, hasCause: true };

  if (h.abort === 'caller-before' || h.abort.endsWith('during-fetch')) return aborted();
  if (h.net.kind === 'network') return { kind: 'NetworkError', method, hasCause: true };

  const net = h.net;
  if (h.abort.endsWith('during-body') && readsBody(h, net)) return aborted();

  const ok = net.status >= 200 && net.status <= 299;
  const ctKind = CONTENT_TYPES[net.contentType]!.kind;
  const noBody = h.method === 'HEAD' || effectiveNullBody(net);

  if (!ok) {
    return {
      kind: 'HttpError',
      method,
      hasCause: false,
      status: net.status,
      body: noBody ? undefined : parsedAs(ctKind, net.body, true),
    };
  }
  if (h.responseType === 'response') return { kind: 'response', status: net.status };
  if (noBody) return { kind: 'ok', data: undefined };
  const data = parsedAs(h.responseType ?? ctKind, net.body, false);
  if (data === PARSE_FAILED) return { kind: 'ParseError', method, hasCause: true, status: net.status };
  return { kind: 'ok', data };
}

// ---- ドライバー ------------------------------------------------------------

/** いつまでも終わらないボディ(読み取り中の中断を起こすため) */
const hangingBody = () => new ReadableStream<Uint8Array>({ start() {} });

async function normalize(value: unknown): Promise<unknown> {
  if (value instanceof Blob) return { blob: await value.text() };
  if (value instanceof ArrayBuffer) return { bytes: new TextDecoder().decode(value) };
  return value;
}

async function drive(h: History, observe: (checkpoint: string, value: unknown) => void) {
  const caller = new AbortController();
  const timers: AbortController[] = [];
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const c = new AbortController();
    timers.push(c);
    return c.signal;
  });
  const fireAbort = () => {
    if (h.abort.startsWith('timeout')) {
      timers[0]!.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    } else {
      caller.abort();
    }
  };
  if (h.abort === 'caller-before') caller.abort();

  const fakeFetch = async (request: Request): Promise<Response> => {
    if (request.signal.aborted) throw request.signal.reason;
    if (h.abort.endsWith('during-fetch')) {
      fireAbort();
      throw new DOMException('This operation was aborted', 'AbortError');
    }
    if (h.net.kind === 'network') throw new TypeError('fetch failed');
    const net = h.net;
    const ct = CONTENT_TYPES[net.contentType]!.ct;
    const headers = ct === null ? undefined : { 'content-type': ct };
    if (effectiveNullBody(net)) return new Response(null, { status: net.status, headers });
    if (h.abort.endsWith('during-body')) {
      // ヘッダーを返したあと、ボディの読み取り中に中断する
      setImmediate(fireAbort);
      return new Response(hangingBody(), { status: net.status, headers });
    }
    const response = new Response(net.body, { status: net.status, headers });
    // ct が null でも Response は text/plain を付けるので、見えている Content-Type を消す
    if (ct === null) response.headers.delete('content-type');
    return response;
  };
  const fetchStub = vi.spyOn(globalThis, 'fetch').mockImplementation(fakeFetch as typeof fetch);

  try {
    const api = createFetcher();
    const usesCaller = h.abort.startsWith('caller');
    const options = {
      method: h.method,
      timeout: h.timeout,
      ...(h.responseType === undefined ? {} : { responseType: h.responseType }),
      ...(usesCaller ? { signal: caller.signal } : {}),
    } as Parameters<typeof api>[1];
    try {
      const result: unknown = await api('https://example.test/r', options);
      if (result instanceof Response) {
        observe('outcome', { kind: 'response', status: result.status });
      } else {
        observe('outcome', { kind: 'ok', data: await normalize(result) });
      }
    } catch (error) {
      if (typeof error !== 'object' || error === null) {
        observe('outcome', { kind: 'not-an-error', value: String(error) });
        return;
      }
      const e = error as Record<string, unknown> & Error;
      // HttpError 以外は元のエラーを cause に持つ
      const base = { kind: e.name, method: e['method'], hasCause: 'cause' in e };
      switch (e.name) {
        case 'HttpError':
          observe('outcome', { ...base, status: e['status'], body: await normalize(e['body']) });
          break;
        case 'ParseError':
          observe('outcome', { ...base, status: e['status'] });
          break;
        case 'TimeoutError':
          observe('outcome', { ...base, timeout: e['timeout'] });
          break;
        default:
          observe('outcome', base);
      }
    }
  } finally {
    fetchStub.mockRestore();
    timeoutSpy.mockRestore();
  }
}

// ---- 登録 ----------------------------------------------------------------

const seen = (trace: ReadonlyArray<Observation>) =>
  trace.find((o) => o.checkpoint === 'outcome')?.value;

oracleProperty({
  id: 'fetcher.request.outcome',
  law: {
    statement:
      '1 回のリクエストの結果(返す値・投げるエラーの種類と中身)は、fetch の結果と中断のタイミングから決まる: まだ終わっていない処理への中断はタイムアウトなら TimeoutError・呼び出し側なら AbortError、fetch の失敗は NetworkError、2xx 以外は HttpError、2xx の壊れた JSON は ParseError、それ以外は解析済みの値。',
    authority:
      'src/errors.ts の表(エラーの発生条件)、src/response.ts の解析規則のコメント、src/request.ts の sendRequest のコメント',
    limits:
      '実ネットワーク・実タイマーなし。タイムアウトと呼び出し側の中断の同時発生、ボディの途中までの読み取り、リクエストボディは扱わない。',
  },
  owns: ['src/request.ts#sendRequest'],
  histories: {
    arbitrary: historyArb,
    runs: 300,
    fixedSeeds: [20261207],
    fixed: [
      {
        name: 'JSON の 200 をボディ読み取り中にタイムアウト',
        history: {
          method: 'GET',
          responseType: undefined,
          timeout: 1234,
          net: { kind: 'response', status: 200, contentType: 0, body: '{"a":1}', nullBody: false },
          abort: 'timeout-during-body',
        },
      },
      {
        name: '200 の壊れた JSON',
        history: {
          method: 'patch',
          responseType: undefined,
          timeout: 5000,
          net: { kind: 'response', status: 200, contentType: 3, body: '{broken', nullBody: false },
          abort: 'none',
        },
      },
      {
        name: '404 の壊れた JSON',
        history: {
          method: 'delete',
          responseType: 'blob',
          timeout: false,
          net: { kind: 'response', status: 404, contentType: 1, body: '{broken', nullBody: false },
          abort: 'none',
        },
      },
    ],
  },
  model: (h: History) => model(h),
  driver: (h, observe) => drive(h, observe),
  check: (_h, trace, owed) => differs('outcome', 'outcome', seen(trace), owed) ?? pass,
  calibrations: [
    {
      name: 'タイムアウトを呼び出し側の中断と取り違える',
      law: 'outcome',
      history: { fixed: 'JSON の 200 をボディ読み取り中にタイムアウト' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'outcome' ? { ...o, value: { kind: 'AbortError', method: 'GET', hasCause: true } } : o,
        ),
    },
    {
      name: '2xx の壊れた JSON を生のテキストで返す',
      law: 'outcome',
      history: { fixed: '200 の壊れた JSON' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'outcome' ? { ...o, value: { kind: 'ok', data: '{broken' } } : o,
        ),
    },
    {
      name: 'エラーの method を小文字のまま残す',
      law: 'outcome',
      history: { fixed: '404 の壊れた JSON' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'outcome'
            ? { ...o, value: { ...(o.value as object), method: 'delete' } }
            : o,
        ),
    },
  ],
});
