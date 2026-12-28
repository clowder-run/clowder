import { expect, it } from "vite-plus/test";

import { composeVolumes } from "../../packages/api/src/resources/removal";

const pinned = [["data", { name: "shop-data" }]];

it.each([
    ["its own", "volumes:\n  data:\n    name: shop-data\n"],
    ["merged ones", "x-base: &base\n  volumes:\n    data:\n      name: shop-data\n<<: *base\n"],
    [
        "merged ones in YAML 1.1",
        "%YAML 1.1\n---\nx-base: &base\n  volumes:\n    data:\n      name: shop-data\n<<: *base\n",
    ],
    [
        "merged ones next to an undefined alias",
        "x-base: &base\n  volumes:\n    data:\n      name: shop-data\n<<: *base\nservices:\n  web:\n    <<: *missing\n    environment: *shared\n",
    ],
    [
        "its own next to broken merges",
        "volumes:\n  data:\n    name: shop-data\nservices:\n  web:\n    <<: text\n  api:\n    <<: [*missing, 1]\n",
    ],
    [
        "its own next to a broken merge in YAML 1.1",
        "%YAML 1.1\n---\nvolumes:\n  data:\n    name: shop-data\nservices:\n  web:\n    <<: text\n",
    ],
    [
        "a list of merged ones",
        "x-a: &a\n  volumes:\n    data:\n      name: shop-data\nx-b: &b {}\n<<: [*b, *a]\n",
    ],
    [
        "merged ones listed with an undefined alias",
        "x-base: &base\n  volumes:\n    data:\n      name: shop-data\n<<: [*missing, 1, *base]\n",
    ],
    [
        "merged ones from an aliased list",
        "x-base: &base\n  volumes:\n    data:\n      name: shop-data\nx-all: &all [*base, *missing]\n<<: *all\n",
    ],
])("finds the volumes a Compose file names: %s", (_, spec) => {
    expect(composeVolumes(spec)).toEqual(pinned);
});

it.each(["services: [", "volumes: *missing\n", "- a\n", "<<: text\n"])(
    "finds none in %j, without throwing",
    (spec) => {
        expect(composeVolumes(spec)).toEqual([]);
    },
);

it("keeps the volumes next to a malformed one", () => {
    expect(composeVolumes("volumes:\n  odd: text\n  data:\n    name: shop-data\n")).toEqual([
        ["odd", null],
        ...pinned,
    ]);
});
