import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/.next/**",
      "**/.open-next/**",
      "**/.wrangler/**",
      "**/next-env.d.ts",
      "packages/shared/src/cloudflare-env.d.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-ignore": "allow-with-description" }],
    },
  },
  {
    files: ["**/*.{ts,tsx,mts,js,mjs}"],
    ignores: ["apps/api/src/db/**", "apps/api/test/db/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(prepare|exec|batch)$/][callee.object.type='MemberExpression'][callee.object.property.name='DB']",
          message:
            "Raw D1 access (DB.prepare/exec/batch) is only allowed in apps/api/src/db. Use a repository function (NFR-01).",
        },
        {
          selector:
            "ImportDeclaration[source.value=/(^|\\/)db\\/(client|scoped)(\\.ts)?$/]",
          message:
            "The D1 handle and the SQL helpers are internal to apps/api/src/db. Import a repository from apps/api/src/db/repos instead (NFR-01).",
        },
        {
          selector:
            "CallExpression[callee.computed=true][callee.property.value=/^(prepare|exec|batch)$/][callee.object.type='MemberExpression'][callee.object.property.name='DB']",
          message:
            "Raw D1 access (DB.prepare/exec/batch) is only allowed in apps/api/src/db. Use a repository function (NFR-01).",
        },
        {
          selector:
            "VariableDeclarator[id.type='ObjectPattern'][init.type='MemberExpression'][init.property.name='DB']",
          message:
            "Raw D1 access (DB.prepare/exec/batch) is only allowed in apps/api/src/db. Use a repository function (NFR-01).",
        },
      ],
    },
  },
);
