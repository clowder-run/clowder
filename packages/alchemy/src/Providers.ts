import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { ClowderAuth } from "./AuthProvider";
import { Bucket, BucketProvider } from "./Bucket";
import { fromAuthProvider } from "./Client";
import { Environment, EnvironmentProvider } from "./Environment";
import { Project, ProjectProvider } from "./Project";
import { ClowderResource, ResourceProvider } from "./Resource";
import { S3Connection, S3ConnectionProvider } from "./S3Connection";

export class Providers extends Provider.ProviderCollection<Providers>()("Clowder") {}

/**
 * Every Clowder resource provider and its credentials. Connect once with
 * `alchemy profile edit --add Clowder`; CI reads `CLOWDER_URL` and `CLOWDER_API_KEY` instead.
 */
export const providers = () =>
    Layer.effect(
        Providers,
        Provider.collection([Project, Environment, ClowderResource, S3Connection, Bucket]),
    ).pipe(
        Layer.provide(
            Layer.mergeAll(
                ProjectProvider(),
                EnvironmentProvider(),
                ResourceProvider(),
                S3ConnectionProvider(),
                BucketProvider(),
            ),
        ),
        Layer.provideMerge(fromAuthProvider()),
        Layer.provideMerge(ClowderAuth),
        Layer.provideMerge(ProfileStoreLive),
        Layer.provideMerge(CredentialsStoreLive),
        Layer.orDie,
    );
