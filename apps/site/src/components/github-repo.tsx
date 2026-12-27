import branchFork from "$lib/lunicons/BranchForkIcon.svelte?raw";
import brandGithub from "$lib/lunicons/BrandGithubIcon.svelte?raw";
import star from "$lib/lunicons/StarIcon.svelte?raw";
import { lunicon } from "@/components/lunicon";
import { gitConfig, type RepoStats } from "@/lib/shared";

const GitForkIcon = lunicon(branchFork);

const GithubIcon = lunicon(brandGithub);

const StarIcon = lunicon(star);

const formatter = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** The repo with its stars and forks, matching Fumadocs' GithubInfo. */
export function GithubRepo({ stats }: { stats: RepoStats | null }) {
    return (
        <a
            href={`https://github.com/${gitConfig.user}/${gitConfig.repo}`}
            rel="noreferrer noopener"
            target="_blank"
            className="flex flex-col gap-1.5 rounded-lg p-2 text-sm text-fd-foreground/80 transition-colors hover:bg-fd-accent hover:text-fd-accent-foreground"
        >
            <p className="flex items-center gap-2 truncate">
                <GithubIcon className="size-3.5" />
                {gitConfig.user}/{gitConfig.repo}
            </p>
            {stats && (
                <div className="flex items-center gap-1 text-xs text-fd-muted-foreground">
                    <StarIcon className="size-3" />
                    <span>{formatter.format(stats.stars)}</span>
                    <GitForkIcon className="ms-2 size-3" />
                    <span>{formatter.format(stats.forks)}</span>
                </div>
            )}
        </a>
    );
}
