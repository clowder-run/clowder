import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { ImageResponse } from "takumi-js/response";
import { ClowderLogo } from "@/components/clowder-logo";
import { appName } from "@/lib/shared";
import { ditherPixels, noise } from "$lib/dither";

// The same Allo cut the docs use (allo-font/friendly).
const allo = readFile(
    fileURLToPath(import.meta.resolve("allo-font/fonts/webfonts/AlloVariableFriendly.woff2")),
);

/** The logo, dithered in the violet accent and cropped by the image's top right corner: one pixel per 10px square. */
async function ditheredLogo() {
    const [columns, rows] = [120, 63];

    const logo = await sharp(
        Buffer.from(
            renderToStaticMarkup(
                <ClowderLogo width={columns} height={rows} viewBox="-43.5 6.5 91 47.8" />,
            ),
        ),
    )
        .extractChannel("alpha")
        .raw()
        .toBuffer();

    const pixels = ditherPixels(
        columns,
        rows,
        (x, y) =>
            logo[y * columns + x] > 127
                ? 0.7 - (y / rows) * 1.25 + (x / columns) * 0.45 + 0.3 * noise(x / 13, y / 13)
                : 0,
        [131, 65, 190],
    );

    const png = await sharp(pixels, { raw: { width: columns, height: rows, channels: 4 } })
        .png()
        .toBuffer();

    return `data:image/png;base64,${png.toString("base64")}`;
}

const logo = ditheredLogo();

export interface OGImageProps {
    title: string;
    description?: string;
}

/** A 1200×630 social preview for a page: the logo, its title and its description. */
export async function ogImage({ title, description }: OGImageProps) {
    return new ImageResponse(
        <div
            style={{
                display: "flex",
                flexDirection: "column",
                width: "100%",
                height: "100%",
                padding: 80,
                color: "white",
                fontFamily: "Allo",
                // The docs' darkest neutral (global.css).
                backgroundColor: "oklch(0.145 0.008 305)",
            }}
        >
            <img
                src={await logo}
                width={1200}
                height={630}
                style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    zIndex: -1,
                    imageRendering: "pixelated",
                }}
            />
            <div style={{ display: "flex", alignItems: "center", gap: 16, fontSize: 36 }}>
                {/* The docs' default violet accent (global.css). */}
                <ClowderLogo width={52} height={52} fill="oklch(0.52 0.19 305)" />
                {appName}
            </div>
            <span style={{ marginTop: "auto", fontSize: 84, fontWeight: 650 }}>{title}</span>
            {description && (
                <span
                    style={{
                        marginTop: 20,
                        fontSize: 38,
                        lineHeight: 1.35,
                        color: "rgba(255,255,255,0.6)",
                        lineClamp: 2,
                    }}
                >
                    {description}
                </span>
            )}
        </div>,
        { width: 1200, height: 630, format: "webp", fonts: [{ name: "Allo", data: await allo }] },
    );
}
