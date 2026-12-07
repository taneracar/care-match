import {
  GraphQLError,
  Kind,
  NoSchemaIntrospectionCustomRule,
  type ASTVisitor,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValidationContext,
} from "graphql";
import { createYoga, type Plugin } from "graphql-yoga";
import { createLoaders, loadViewer, type Ctx } from "./context.ts";
import type { Db } from "./db.ts";
import { schema } from "./schema.ts";

export const MAX_DEPTH = 8;

/** Rejects queries nested deeper than `max` fields, following fragments (with a cycle guard). */
export function depthLimit(max: number) {
  return (ctx: ValidationContext): ASTVisitor => {
    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const d of ctx.getDocument().definitions) if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);

    const depth = (set: SelectionSetNode | undefined, seen: Set<string>): number => {
      if (!set) return 0;
      let deepest = 0;
      for (const s of set.selections) {
        if (s.kind === Kind.FIELD) {
          if (s.name.value.startsWith("__")) continue;
          deepest = Math.max(deepest, 1 + depth(s.selectionSet, seen));
        } else if (s.kind === Kind.INLINE_FRAGMENT) {
          deepest = Math.max(deepest, depth(s.selectionSet, seen));
        } else {
          const name = s.name.value;
          if (seen.has(name)) continue;
          deepest = Math.max(deepest, depth(fragments.get(name)?.selectionSet, new Set(seen).add(name)));
        }
      }
      return deepest;
    };

    return {
      OperationDefinition(node) {
        const d = depth(node.selectionSet, new Set());
        if (d > max) ctx.reportError(new GraphQLError(`Query depth ${d} exceeds the limit of ${max}.`, { nodes: [node] }));
      },
    };
  };
}

export interface AppOptions {
  db: Db;
  now?: () => Date;
  production?: boolean;
  logging?: boolean;
}

export function createApp({ db, now = () => new Date(), production = false, logging = true }: AppOptions) {
  const rules: Plugin = {
    onValidate({ addValidationRule }) {
      addValidationRule(depthLimit(MAX_DEPTH));
      if (production) addValidationRule(NoSchemaIntrospectionCustomRule);
    },
  };

  return createYoga<object, Ctx>({
    schema,
    graphqlEndpoint: "/graphql",
    graphiql: !production,
    landingPage: false,
    logging,
    plugins: [rules],
    // Unexpected errors are masked; only GraphQLErrors we throw on purpose reach the client.
    maskedErrors: true,
    context: async ({ request }) => {
      // DEMO AUTH: the user id comes straight from a header. A real deployment would verify a
      // session or JWT here; this stand-in exists so the role rules can be exercised end to end.
      const viewer = await loadViewer(db, request.headers.get("x-demo-user"));
      return { db, viewer, now, loaders: createLoaders(db, viewer) };
    },
  });
}
