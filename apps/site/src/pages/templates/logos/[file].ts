import { readFile } from "node:fs/promises";
import type { APIRoute, GetStaticPaths, InferGetStaticPropsType } from "astro";
import sharp from "sharp";
import { templates } from "@/lib/templates";

export const prerender = true;

export const getStaticPaths = (() =>
    templates.map((template) => ({
        params: { file: template.logoFile },
        props: {
            logoPath: template.logoPath,
            logoMime: template.logoMime,
        },
    }))) satisfies GetStaticPaths;

// Shown at 40 pixels at most, so twice that and a bit: some of the files are 500 pixels wide.
const LOGO_SIZE = 96;

export const GET: APIRoute<InferGetStaticPropsType<typeof getStaticPaths>> = async ({ props }) => {
    const file = await readFile(props.logoPath);

    const logo =
        props.logoMime === "image/png"
            ? await sharp(file)
                  .resize(LOGO_SIZE, LOGO_SIZE, { fit: "inside", withoutEnlargement: true })
                  .png({ compressionLevel: 9 })
                  .toBuffer()
            : file;

    return new Response(new Uint8Array(logo), { headers: { "content-type": props.logoMime } });
};
