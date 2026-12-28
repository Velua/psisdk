export const settingsFile = "build-profiles.json";
export const outputProfile = "build-profile.json";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export function profileName(value) {
    if (value !== "debug" && value !== "release")
        throw Error("Select the debug or release profile.");
    return value;
}
export function resolveBuildProfile(files, override="release") {
    if (files.has(settingsFile)) throw Error("Remove build-profiles.json and choose --profile instead.");
    const name = profileName(override);
    return Object.freeze(name === "debug" ? {name, optLevel:"0"} : {name});
}
export function profileBytes(profile) {
    return encoder.encode(JSON.stringify({ format: 1, name: profile.name, optLevel: profile.optLevel ?? "default" }) + "\n");
}
export function stampProfile(files, source, profile) {
    if (files.has(outputProfile))
        throw Error(outputProfile + " is reserved for the compiler.");
    if (profile.name === "debug")
        files.set(outputProfile, profileBytes(profile));
}
export function recordedProfile(source, files, expected) {
    const bytes = files.get(outputProfile);
    if (bytes && bytes.length > 256)
        throw Error("Oversized " + outputProfile);
    const name = bytes ? profileName(JSON.parse(decoder.decode(bytes))?.name) : "release";
    const profile = resolveBuildProfile(source, name);
    if (expected !== undefined && profileName(expected) !== name)
        throw Error("Expected " + expected + " but the build uses " + name + ".");
    if (bytes) {
        const canonical = profileBytes(profile);
        if ((name === "release") ||
            canonical.length !== bytes.length || canonical.some((x, i) => x !== bytes[i]))
            throw Error(outputProfile + " differs from the source recipe.");
    }
    return profile;
}
