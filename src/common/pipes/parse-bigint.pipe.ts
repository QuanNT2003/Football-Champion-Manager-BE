import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

export const MAX_UINT64 = 18446744073709551615n;
const POSITIVE_UINT64_RE = /^[1-9]\d{0,19}$/;

export function parsePositiveBigInt(value: unknown, label = 'ID'): bigint {
  if (typeof value === 'bigint') {
    if (value > 0n && value <= MAX_UINT64) return value;
    throw new BadRequestException(`${label} không hợp lệ`);
  }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value > 0) return BigInt(value);
    throw new BadRequestException(`${label} không hợp lệ`);
  }
  const normalized = String(value ?? '').trim();
  if (!POSITIVE_UINT64_RE.test(normalized)) {
    throw new BadRequestException(`${label} không hợp lệ`);
  }
  const parsed = BigInt(normalized);
  if (parsed <= 0n || parsed > MAX_UINT64) {
    throw new BadRequestException(`${label} không hợp lệ`);
  }
  return parsed;
}

export function parseOptionalPositiveBigInt(value: unknown, label = 'ID'): bigint | undefined {
  if (value === undefined || value === null) return undefined;
  const normalized = String(value).trim();
  if (!normalized || normalized === 'undefined' || normalized === 'null') return undefined;
  return parsePositiveBigInt(normalized, label);
}

export function parseBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

@Injectable()
export class ParseBigIntPipe implements PipeTransform<string, bigint> {
  constructor(private readonly label = 'ID') {}

  transform(value: string): bigint {
    return parsePositiveBigInt(value, this.label);
  }
}

@Injectable()
export class ParseOptionalBigIntPipe implements PipeTransform<string | undefined, bigint | undefined> {
  constructor(private readonly label = 'ID') {}

  transform(value: string | undefined): bigint | undefined {
    return parseOptionalPositiveBigInt(value, this.label);
  }
}
