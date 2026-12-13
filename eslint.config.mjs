import js from "@eslint/js";
import jest from "eslint-plugin-jest";
import globals from "globals";
import eslintConfigPrettier from "eslint-config-prettier";

export default [
    { ignores: ['src/admin/vue.runtime.global.prod.js', 'public/admin/**', 'packages/*/dist/**'] },
    js.configs.recommended,
    eslintConfigPrettier,
    {
        files: ["scripts/**/*.js", ".agents/skills/**/scripts/**/*.js", "__mocks__/**/*.js", "packages/**/*.js"],
        languageOptions: { sourceType: "commonjs", globals: { ...globals.node } }
    },
    {
        files: ["scripts/**/*.mjs", "docs/examples/outcome-changes-poller.mjs", "docs/examples/watchlist-feed-poller.mjs"],
        languageOptions: { globals: { ...globals.nodeBuiltin } }
    },
    {
        files: ["__mocks__/**/*.js"],
        languageOptions: { globals: { ...jest.environments.globals.globals } }
    },
    {
        files: ["src/**/*.js", "*.js", "tests/**/*.js", "ops/**/*.js"],
        rules: {
            "brace-style": ["error", "1tbs", { "allowSingleLine": true }],
            "comma-dangle": ["error", "always-multiline"],
            "comma-spacing": "error",
            "comma-style": "error",
            "curly": ["error", "multi-line", "consistent"],
            "dot-location": ["error", "property"],
            "indent": ["error", "tab"],
            "max-nested-callbacks": ["error", { "max": 5 }],
            "max-statements-per-line": ["error", { "max": 2 }],
            "no-console": "off",
            "no-empty-function": "off",
            "no-floating-decimal": "error",
            "no-lonely-if": "error",
            "no-multi-spaces": "error",
            "no-multiple-empty-lines": ["error", { "max": 2, "maxEOF": 1, "maxBOF": 0 }],
            "no-shadow": ["error", { "allow": ["err", "resolve", "reject"] }],
            "no-trailing-spaces": ["error"],
            "no-var": "error",
            "object-curly-spacing": ["error", "always"],
            "prefer-const": "error",
            "quotes": ["error", "single"],
            "semi": ["error", "always"],
            "space-before-blocks": "error",
            "space-before-function-paren": ["error", {
                "anonymous": "never",
                "named": "never",
                "asyncArrow": "always"
            }],
            "space-in-parens": "error",
            "space-infix-ops": "error",
            "space-unary-ops": "error",
            "spaced-comment": "error",
            "yoda": "error",
            "no-unused-vars": "off",
            "no-prototype-builtins": "off",
            "preserve-caught-error": "off",
            "no-useless-assignment": "off",
            "no-useless-escape": "off",
            "no-dupe-class-members": "off",
            "no-async-promise-executor": "off",
            "no-redeclare": "off"
        }
    },
    {
        files: ["src/**/*.js", "*.js", "tests/**/*.js", "ops/**/*.js"],
        ignores: ["tests/performance/load/**"],
        languageOptions: { ecmaVersion: 2022, sourceType: "commonjs", globals: { ...globals.node } }
    },
    {
        files: ["src/openapi/swagger-initializer.js"],
        languageOptions: {
            globals: { window: "readonly", SwaggerUIBundle: "readonly", SwaggerUIStandalonePreset: "readonly" }
        }
    },
    {
        files: ["src/admin/admin-request.js"],
        languageOptions: { globals: { window: "readonly" } }
    },
    {
        files: ["tests/**/*.js", "tests/setup.js", "packages/**/tests/**/*.js"],
        plugins: { jest },
        rules: {
            ...jest.configs["flat/recommended"].rules,
            "max-nested-callbacks": "off",
            "no-console": "off",
            "no-empty-function": "off",
            "no-redeclare": "off",
            "jest/no-conditional-expect": "off",
            "jest/no-done-callback": "off",
            "no-unused-vars": "off",
            "no-prototype-builtins": "off",
            "no-shadow": "off"
        }
    },
    {
        files: ["tests/**/*.js", "tests/setup.js", "packages/**/tests/**/*.js"],
        ignores: ["tests/performance/load/**"],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: "commonjs",
            globals: { ...globals.node, ...jest.environments.globals.globals, saveEnv: "readonly", restoreEnv: "readonly" }
        }
    },
    {
        files: ["tests/performance/load/*.js"],
        languageOptions: { sourceType: "module", globals: { __ENV: "readonly", __VU: "readonly", __ITER: "readonly", open: "readonly" } }
    }
];
