import { defineBackend } from '@aws-amplify/backend';
import { auth } from './auth/resource';
import { data } from './data/resource';

/**
 * QuoteLens v1.1 AWS Amplify Gen 2 Backend
 * - Cognito email authentication for studio owners (strictly owner-scoped quotes & cost margins)
 * - AppSync + DynamoDB Data API with studio-private cost models and client approval receipts
 */
export const backend = defineBackend({
  auth,
  data,
});
