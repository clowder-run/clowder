import BellRinging from "$lib/lunicons/BellRingIcon.svelte";
import FolderOpen from "$lib/lunicons/FolderOpenIcon.svelte";
import GitBranch from "$lib/lunicons/BranchIcon.svelte";
import HardDrive from "$lib/lunicons/DatabaseIcon.svelte";
import LayoutDashboard from "$lib/lunicons/HomeIcon.svelte";
import Rocket from "$lib/lunicons/RocketIcon.svelte";
import Server from "$lib/lunicons/ServerIcon.svelte";
import Stack from "$lib/lunicons/LayersIcon.svelte";
import Settings from "$lib/lunicons/SettingsIcon.svelte";

/** The sidebar's sections; the header title reads the same names. */
export const mainSections = [
    { title: "Home", url: "/", icon: LayoutDashboard },
    { title: "Projects", url: "/projects", icon: FolderOpen },
    { title: "Deployments", url: "/deployments", icon: Rocket },
    { title: "Templates", url: "/templates", icon: Stack },
];

export const configSections = [
    { title: "Clusters", url: "/clusters", icon: Server },
    { title: "Git connections", url: "/git", icon: GitBranch },
    { title: "S3 connections", url: "/s3", icon: HardDrive },
    { title: "Notification channels", url: "/notifications", icon: BellRinging },
    { title: "Settings", url: "/settings", icon: Settings },
];

export function isSectionActive(url: string, pathname: string) {
    return url === "/" ? pathname === "/" : pathname.startsWith(url);
}

/** A project's own views, which get the project sidebar and switcher. */
export function isProjectView(routeId: string | null) {
    return (
        routeId === "/(app)/projects/[projectId]/canvas" ||
        routeId === "/(app)/projects/[projectId]/metrics"
    );
}

export function sectionTitle(pathname: string) {
    return (
        [...mainSections, ...configSections].find((section) =>
            isSectionActive(section.url, pathname),
        )?.title ?? "Home"
    );
}
