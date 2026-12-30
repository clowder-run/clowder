import { DOCKER_HUB, parseImageReference } from "@clowder/config/image-reference";
import type { RegistryLogin } from "@clowder/db/registry-logins";

export type DockerLogin = Pick<RegistryLogin, "registry" | "username" | "password">;

// The name Docker and BuildKit keep a Docker Hub login under.
const DOCKER_HUB_KEY = "https://index.docker.io/v1/";

const auth = ({ username, password }: DockerLogin) =>
    Buffer.from(`${username}:${password}`).toString("base64");

/** The logins as Docker's `config.json`, which `DOCKER_AUTH_CONFIG` shares. */
export function dockerConfig(logins: DockerLogin[]) {
    return JSON.stringify({
        auths: Object.fromEntries(
            logins.map((login) => [
                login.registry === DOCKER_HUB ? DOCKER_HUB_KEY : login.registry,
                { auth: auth(login) },
            ]),
        ),
    });
}

/** What to mask in logs: the passwords, also as registries are sent them. */
export const loginCredentials = (logins: DockerLogin[]) =>
    logins.flatMap((login) => [login.password, auth(login)]);

/** The registries that images are pulled from. */
export const imageRegistries = (images: string[]) =>
    new Set(images.map((image) => parseImageReference(image)?.registry));
