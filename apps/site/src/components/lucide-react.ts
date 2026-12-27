import alertCircle from "$lib/lunicons/AlertCircleIcon.svelte?raw";
import alertTriangle from "$lib/lunicons/AlertTriangleIcon.svelte?raw";
import alignLeft from "$lib/lunicons/AlignLeftIcon.svelte?raw";
import check from "$lib/lunicons/CheckIcon.svelte?raw";
import checkCircle from "$lib/lunicons/CheckCircleIcon.svelte?raw";
import chevronDown from "$lib/lunicons/ChevronDownIcon.svelte?raw";
import chevronLeft from "$lib/lunicons/ChevronLeftIcon.svelte?raw";
import chevronRight from "$lib/lunicons/ChevronRightIcon.svelte?raw";
import chevronUpDown from "$lib/lunicons/ChevronUpDownIcon.svelte?raw";
import clipboard from "$lib/lunicons/ClipboardIcon.svelte?raw";
import clipboardCheck from "$lib/lunicons/ClipboardCheckIcon.svelte?raw";
import copy from "$lib/lunicons/CopyIcon.svelte?raw";
import edit from "$lib/lunicons/EditIcon.svelte?raw";
import externalLink from "$lib/lunicons/ExternalLinkIcon.svelte?raw";
import hashtag from "$lib/lunicons/HashtagIcon.svelte?raw";
import info from "$lib/lunicons/InfoIcon.svelte?raw";
import language from "$lib/lunicons/LanguageIcon.svelte?raw";
import lightbulb from "$lib/lunicons/LightbulbIcon.svelte?raw";
import link2 from "$lib/lunicons/Link2Icon.svelte?raw";
import messageCircle from "$lib/lunicons/MessageCircleIcon.svelte?raw";
import monitor from "$lib/lunicons/MonitorIcon.svelte?raw";
import moon from "$lib/lunicons/MoonIcon.svelte?raw";
import search from "$lib/lunicons/SearchIcon.svelte?raw";
import sidebar from "$lib/lunicons/SidebarIcon.svelte?raw";
import sun from "$lib/lunicons/SunIcon.svelte?raw";
import x from "$lib/lunicons/XIcon.svelte?raw";
import xCircle from "$lib/lunicons/XCircleIcon.svelte?raw";
import { lunicon } from "./lunicon";

// Stands in for `lucide-react` (see astro.config.mjs), so Fumadocs draws its own icons with Lunicons too.
// The build fails when Fumadocs imports a name that is missing here.
export const Airplay = lunicon(monitor);

export const Check = lunicon(check);

export const ChevronDown = lunicon(chevronDown);

export const ChevronLeft = lunicon(chevronLeft);

export const ChevronRight = lunicon(chevronRight);

export const ChevronsUpDown = lunicon(chevronUpDown);

export const CircleAlert = lunicon(alertCircle);

export const CircleCheck = lunicon(checkCircle);

export const CircleX = lunicon(xCircle);

export const Clipboard = lunicon(clipboard);

export const Copy = lunicon(copy);

export const CopyCheckIcon = lunicon(clipboardCheck);

export const Edit = lunicon(edit);

export const ExternalLink = lunicon(externalLink);

export const ExternalLinkIcon = lunicon(externalLink);

export const Hash = lunicon(hashtag);

export const Info = lunicon(info);

export const Languages = lunicon(language);

export const Lightbulb = lunicon(lightbulb);

export const LinkIcon = lunicon(link2);

export const MessageCircleIcon = lunicon(messageCircle);

export const Moon = lunicon(moon);

export const Search = lunicon(search);

export const SearchIcon = lunicon(search);

export const SidebarIcon = lunicon(sidebar);

export const Sun = lunicon(sun);

export const Text = lunicon(alignLeft);

export const TextIcon = lunicon(alignLeft);

export const TriangleAlert = lunicon(alertTriangle);

export const X = lunicon(x);
