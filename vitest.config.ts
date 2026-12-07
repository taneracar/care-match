import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "web/src/**/*.test.tsx"],
    testTimeout: 20_000,
    // graphql ships separate dev/prod and ESM/CJS builds. Inlining yoga and graphql-tools makes them
    // load the same copy of graphql as our code, so `instanceof GraphQLError` holds (as it does in Node).
    server: { deps: { inline: [/graphql-yoga/, /@graphql-tools/, /@envelop/] } },
  },
});
