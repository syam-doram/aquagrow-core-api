import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { RefreshToken } from '../db.js';

dotenv.config();

const TEST_ONLY_JWT_SECRET = '__aquagrow_test_only_jwt_secret__';
const TEST_ONLY_REFRESH_SECRET = '__aquagrow_test_only_refresh_secret__';

function isTestEnv(): boolean {
  return process.env.NODE_ENV === 'test';
}

export function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET?.trim();
  if (configured) return configured;
  if (isTestEnv()) return TEST_ONLY_JWT_SECRET;
  throw new Error('JWT_SECRET environment variable is required outside test mode');
}

export function getRefreshSecret(): string {
  const configured = process.env.REFRESH_TOKEN_SECRET?.trim();
  if (configured) return configured;
  if (isTestEnv()) return TEST_ONLY_REFRESH_SECRET;
  throw new Error('REFRESH_TOKEN_SECRET environment variable is required outside test mode');
}

export function assertAuthConfig(): void {
  getJwtSecret();
  getRefreshSecret();
}

export const JWT_SECRET = process.env.JWT_SECRET?.trim() || (isTestEnv() ? TEST_ONLY_JWT_SECRET : '');
export const REFRESH_SECRET = process.env.REFRESH_TOKEN_SECRET?.trim() || (isTestEnv() ? TEST_ONLY_REFRESH_SECRET : '');
export const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';
export const REFRESH_EXPIRES_IN = process.env.REFRESH_EXPIRES_IN || '7d';
export const JWT_ISSUER = process.env.JWT_ISSUER || 'aquagrow-core-api';
export const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'aquagrow-clients';

export const signAccess = (payload: Record<string, any>): string =>
  jwt.sign(payload, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn: JWT_EXPIRES_IN,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  } as jwt.SignOptions);

export const signRefresh = (payload: Record<string, any>): string =>
  jwt.sign(payload, getRefreshSecret(), {
    algorithm: 'HS256',
    expiresIn: REFRESH_EXPIRES_IN,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  } as jwt.SignOptions);

export const verifyAccessToken = (token: string): any =>
  jwt.verify(token, getJwtSecret(), {
    algorithms: ['HS256'],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });

export const verifyRefreshToken = (token: string): any =>
  jwt.verify(token, getRefreshSecret(), {
    algorithms: ['HS256'],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });

export const saveRefreshToken = async (userId: string, token: string): Promise<void> => {
  const expiryDate = new Date();
  expiryDate.setDate(expiryDate.getDate() + 7);
  await new RefreshToken({ userId, token, expiryDate }).save();
};
