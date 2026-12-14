import { defineAuth } from '@aws-amplify/backend';

/**
 * QuoteLens Cognito Authentication (Amplify Gen 2)
 * Uses email sign-in within the AWS Cognito Free Tier (10,000 MAUs, Essentials/Lite).
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
  },
});
