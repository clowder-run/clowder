import type { RequestHandler } from "@sveltejs/kit";

const html = `<!doctype html>
<html>
    <head>
        <title>Clowder API Reference</title>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
    </head>
    <body>
        <div id="app"></div>
        <script
            src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0/dist/browser/standalone.js"
            integrity="sha384-xe2T/vWpnA8/GyHv6E94/qAF/Ajwj9UzVI2Q5fRon0voFzu5RRIIc+3+XDsFp5zB"
            crossorigin="anonymous"
        ></script>
        <script>
            Scalar.createApiReference("#app", { url: "/api-reference/spec.json" });
        </script>
    </body>
</html>`;

export const GET: RequestHandler = () =>
    new Response(html, { headers: { "Content-Type": "text/html" } });
