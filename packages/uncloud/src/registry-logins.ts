import { DOCKER_HUB, parseImageReference } from "@clowder/config/image-reference";
import type { RegistryLogin } from "@clowder/db/registry-logins";

export type DockerLogin = Pick<RegistryLogin, "registry" | "username" | "password">;

// What Docker and BuildKit look a Docker Hub login up by: the first for `docker.io` and images
// without a registry, the second for ones that write it out.
const DOCKER_HUB_KEYS = ["https://index.docker.io/v1/", DOCKER_HUB];

const auth = ({ username, password }: DockerLogin) =>
    Buffer.from(`${username}:${password}`).toString("base64");

/** The logins as Docker's `config.json`, which `DOCKER_AUTH_CONFIG` shares. */
export function dockerConfig(logins: DockerLogin[]) {
    return JSON.stringify({
        auths: Object.fromEntries(
            logins.flatMap((login) =>
                (login.registry === DOCKER_HUB ? DOCKER_HUB_KEYS : [login.registry]).map((key) => [
                    key,
                    { auth: auth(login) },
                ]),
            ),
        ),
    });
}

/** What to mask in logs: the passwords, also as registries are sent them. */
export const loginCredentials = (logins: DockerLogin[]) =>
    logins.flatMap((login) => [login.password, auth(login)]);

/** The registries that images are pulled from. */
export const imageRegistries = (images: string[]) =>
    new Set(images.map((image) => parseImageReference(image)?.registry));
