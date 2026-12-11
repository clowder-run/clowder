import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, it } from "vite-plus/test";
import { requireReadableSpacingRule } from "../../tools/oxlint/anti-slop/rules/require-readable-spacing";

RuleTester.describe = describe;

RuleTester.it = it;

const block = "if (ready) {\n    start();\n}\n";

// oxlint 1.97 crashes looking up a node inside a module declaration, which the rule works around.
const declarations = {
    "declare global":
        "declare global {\n    interface A {\n        a: string;\n    }\n\n    var b: string;\n}\n",
    "declare module":
        'declare module "x" {\n    interface A {\n        a: string;\n    }\n\n    interface B {\n        b: string;\n    }\n}\n',
};

new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } }).run(
    "require-readable-spacing",
    requireReadableSpacingRule,
    {
        valid: Object.entries(declarations).map(([name, declaration]) => ({
            name: `${name} is linted without crashing`,
            code: `${declaration}\n${block}\nstop();\n`,
        })),
        invalid: [
            ...Object.entries(declarations).map(([name, declaration]) => ({
                name: `a block after ${name} still needs a blank line`,
                code: `${declaration}\n${block}stop();\n`,
                output: `${declaration}\n${block}\nstop();\n`,
                errors: 1,
            })),
            {
                name: "a block inside a function still needs a blank line",
                code: `function run() {\n    {\n        start();\n    }\n    stop();\n}\n`,
                output: `function run() {\n    {\n        start();\n    }\n\n    stop();\n}\n`,
                errors: 1,
            },
        ],
    },
);
