#!/usr/bin/env python3
"""
Packing Recorder release helper.

Builds the MSIX (appx) package locally and/or releases a new version tag.

Options:
  1. Release new tag + MSIX local creation
  2. Release new tag only
  3. Create MSIX locally only

Usage:
  python release.py [OPTION] [--version vX.Y.Z] [--dry-run] [--force] [--yes]

OPTION:
  1 | --both     Option 1: build MSIX locally, then create + push a new version tag
  2 | --tag      Option 2: create + push a new version tag only
  3 | --msix     Option 3: build the MSIX (appx) package locally only

If no OPTION is given, an interactive menu is shown.

Flags:
  --version vX.Y.Z   Use an explicit version (default: auto-increment patch from the
                     latest tag for tag releases; current package.json version for a
                     local-only MSIX build)
  --dry-run          Print the commands that would run without executing them
  --force            Skip the safety checks (clean tree, on main, synced with origin/main)
  --yes              Skip the confirmation prompt before pushing a tag
"""

import argparse
import glob
import json
import os
import re
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.abspath(__file__))
PACKAGE_JSON = os.path.join(REPO_ROOT, "package.json")
VERSION_RE = re.compile(r"^v\d+\.\d+\.\d+$")


def run_cmd(cmd, dry_run=False):
    """Run a shell command in the repo root. `cmd` is a string (uses shell on Windows)."""
    print(f"> {cmd}")
    if dry_run:
        return None
    result = subprocess.run(cmd, cwd=REPO_ROOT, shell=True)
    if result.returncode != 0:
        print(f"[error] command failed: {cmd}", file=sys.stderr)
        sys.exit(result.returncode)
    return result


def git(cmd, dry_run=False, capture=False):
    full = f"git {cmd}"
    print(f"> {full}")
    if dry_run:
        return ""
    result = subprocess.run(full, cwd=REPO_ROOT, shell=True, capture_output=capture, text=True)
    if result.returncode != 0:
        print(f"[error] git {cmd.split()[0]} failed", file=sys.stderr)
        sys.exit(result.returncode)
    return result.stdout.strip() if capture else result


def read_package_version():
    with open(PACKAGE_JSON, encoding="utf-8") as f:
        return json.load(f)["version"]


def latest_tag():
    try:
        return git("describe --tags --abbrev=0", capture=True)
    except SystemExit:
        return ""


def next_patch_version(tag):
    major, minor, patch = tag.lstrip("v").split(".")
    return f"v{major}.{minor}.{int(patch) + 1}"


def tag_exists(tag):
    return bool(git(f"tag -l {tag}", capture=True))


def normalize_tag(version):
    version = version.strip()
    return version if version.startswith("v") else f"v{version}"


def default_version():
    """Next patch version derived from the latest git tag (e.g. v6.0.2 -> v6.0.3)."""
    last = latest_tag()
    if not last or not VERSION_RE.match(last):
        print(f"[error] could not derive next version from latest tag: {last!r}", file=sys.stderr)
        sys.exit(1)
    return next_patch_version(last)


def resolve_version(explicit, for_tag):
    """Return the target version tag (vX.Y.Z) to use, or None if the build should
    just use the current package.json version (local-only MSIX build, no explicit version)."""
    if explicit:
        tag = normalize_tag(explicit)
        if not VERSION_RE.match(tag):
            print(f"[error] version must match vX.Y.Z, got: {tag}", file=sys.stderr)
            sys.exit(1)
        return tag
    if for_tag:
        return default_version()
    return None


def preflight(dry_run=False, force=False):
    branch = git("branch --show-current", capture=True) if not dry_run else "main"
    if branch != "main":
        print(f"[warn] not on 'main' (current branch: {branch})", file=sys.stderr)
        if not force:
            sys.exit(1)

    status = git("status --porcelain --untracked-files=no", capture=True) if not dry_run else ""
    if status:
        print(f"[warn] working tree has uncommitted changes:\n{status}", file=sys.stderr)
        if not force:
            sys.exit(1)

    # Untracked files are not part of the commit being tagged, so only warn.
    untracked = git("ls-files --others --exclude-standard", capture=True) if not dry_run else ""
    if untracked:
        print(f"[info] untracked files (ignored by this check):\n{untracked}")

    if not dry_run:
        git("fetch origin")
        head = git("rev-parse HEAD", capture=True)
        origin = git("rev-parse origin/main", capture=True)
        if head != origin:
            print(
                f"[warn] local HEAD differs from origin/main\n"
                f"  HEAD:        {head}\n"
                f"  origin/main: {origin}",
                file=sys.stderr,
            )
            if not force:
                sys.exit(1)


def set_package_version(version, dry_run=False):
    """Bump package.json (+ lockfile) to `version` (e.g. '6.0.3'), like the CI does.
    Callers must restore afterwards with restore_package_version()."""
    print(f"> npm version {version} --no-git-tag-version")
    if not dry_run:
        result = subprocess.run(
            f"npm version {version} --no-git-tag-version", cwd=REPO_ROOT, shell=True
        )
        if result.returncode != 0:
            print(f"[error] npm version {version} failed", file=sys.stderr)
            sys.exit(result.returncode)


def restore_package_version(dry_run=False):
    """Restore package.json + package-lock.json to their committed state (the tree is
    guaranteed clean before a build, so this is safe)."""
    if dry_run:
        return
    git("checkout -- package.json package-lock.json")


def build_msix(version, dry_run=False):
    """Build the MSIX (appx) package locally.
    `version` is the target version tag (vX.Y.Z) or None to use package.json as-is."""
    current = read_package_version()
    target = version.lstrip("v") if version else current
    bump = target != current

    print("\n== Building MSIX (appx) locally ==")
    # Remove stale appx artifacts so the report below shows only this build's output.
    if not dry_run:
        for old in glob.glob(os.path.join(REPO_ROOT, "dist", "*.appx")):
            os.remove(old)

    if bump:
        print(f"Setting package.json version {current} -> {target} (restored after build)")
        set_package_version(target, dry_run=dry_run)
    try:
        run_cmd("node node_modules/electron-builder/cli.js --win appx --x64", dry_run=dry_run)
    finally:
        if bump:
            restore_package_version(dry_run=dry_run)

    if dry_run:
        return
    artifacts = sorted(glob.glob(os.path.join(REPO_ROOT, "dist", "*.appx")))
    if artifacts:
        print("\nMSIX artifact(s) created:")
        for path in artifacts:
            size = os.path.getsize(path)
            print(f"  {os.path.basename(path)}  ({size / (1024 * 1024):.1f} MB)")
    else:
        print("[warn] no .appx artifact found in dist/")


def release_tag(version, dry_run=False, force=False, yes=False):
    preflight(dry_run=dry_run, force=force)

    print(f"\n== Releasing tag {version} ==")
    if not dry_run and tag_exists(version):
        print(f"[error] tag {version} already exists", file=sys.stderr)
        sys.exit(1)

    if not yes and not dry_run:
        answer = input(f"Push tag {version} to origin and trigger the GitHub release? [y/N] ").strip().lower()
        if answer not in ("y", "yes"):
            print("Aborted.")
            sys.exit(0)

    git(f"tag {version}", dry_run=dry_run)
    git(f"push origin {version}", dry_run=dry_run)
    print(f"Done. GitHub Actions will build and publish the {version} release.")


def prompt_version(default_tag):
    """Ask the user to pick a version for a local MSIX build."""
    print("  Which version do you want to build?")
    print(f"    1. Default release version ({default_tag})")
    print("    2. Custom version")
    try:
        choice = input("  > ").strip()
    except EOFError:
        print("No input given; exiting.")
        sys.exit(1)
    if choice == "1":
        return default_tag
    if choice == "2":
        try:
            custom = input("  Enter custom version (e.g. v6.0.3): ").strip()
        except EOFError:
            print("No input given; exiting.")
            sys.exit(1)
        tag = normalize_tag(custom)
        if not VERSION_RE.match(tag):
            print(f"[error] version must match vX.Y.Z, got: {tag}", file=sys.stderr)
            sys.exit(1)
        return tag
    print(f"[error] invalid choice: {choice!r}", file=sys.stderr)
    sys.exit(1)


def interactive(version_arg, dry_run, force, yes):
    print("Packing Recorder release helper\n")
    print("Choose an option:")
    print("  1. Release new tag + MSIX local creation")
    print("  2. Release new tag only")
    print("  3. Create MSIX locally only")
    try:
        choice = input("> ").strip()
    except EOFError:
        print("No input given; exiting.")
        sys.exit(1)
    if choice not in ("1", "2", "3"):
        print(f"[error] invalid choice: {choice!r}", file=sys.stderr)
        sys.exit(1)
    if choice == "1":
        version = resolve_version(version_arg, for_tag=True)
        print(f"Using version tag: {version}")
        build_msix(version, dry_run=dry_run)
        release_tag(version, dry_run=dry_run, force=force, yes=yes)
    elif choice == "2":
        version = resolve_version(version_arg, for_tag=True)
        print(f"Using version tag: {version}")
        release_tag(version, dry_run=dry_run, force=force, yes=yes)
    else:
        if version_arg:
            version = resolve_version(version_arg, for_tag=True)
        else:
            version = prompt_version(default_version())
        print(f"Using version: {version}")
        build_msix(version, dry_run=dry_run)


def main():
    parser = argparse.ArgumentParser(
        description="Build MSIX locally and/or release a new version tag.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="OPTION can be one of: 1, 2, 3, --both, --tag, --msix",
    )
    parser.add_argument("option", nargs="?", help="1/--both, 2/--tag, or 3/--msix")
    parser.add_argument("--both", action="store_true", help="Option 1: build MSIX locally, then create + push a new version tag")
    parser.add_argument("--tag", action="store_true", help="Option 2: create + push a new version tag only")
    parser.add_argument("--msix", action="store_true", help="Option 3: build the MSIX (appx) package locally only")
    parser.add_argument("--version", help="Explicit version tag, e.g. v6.0.3")
    parser.add_argument("--dry-run", action="store_true", help="Print commands without running them")
    parser.add_argument("--force", action="store_true", help="Skip safety checks")
    parser.add_argument("--yes", action="store_true", help="Skip the tag-push confirmation prompt")
    args = parser.parse_args()

    aliases = {"1": "both", "2": "tag", "3": "msix", "--both": "both", "--tag": "tag", "--msix": "msix"}

    # Long-form flags are equivalent to the positional 1/2/3 option
    flag_option = None
    for flag in ("both", "tag", "msix"):
        if getattr(args, flag):
            if flag_option:
                print("[error] choose only one of --both, --tag, --msix", file=sys.stderr)
                sys.exit(1)
            flag_option = f"--{flag}"
    option = args.option or flag_option
    if args.option and flag_option:
        print(f"[error] use either {args.option!r} or {flag_option}, not both", file=sys.stderr)
        sys.exit(1)

    if not option:
        interactive(args.version, args.dry_run, args.force, args.yes)
        return
    if option not in aliases:
        print(f"[error] unknown option: {option}", file=sys.stderr)
        sys.exit(1)
    mode = aliases[option]

    if mode == "both":
        version = resolve_version(args.version, for_tag=True)
        print(f"Using version tag: {version}")
        build_msix(version, dry_run=args.dry_run)
        release_tag(version, dry_run=args.dry_run, force=args.force, yes=args.yes)
    elif mode == "tag":
        version = resolve_version(args.version, for_tag=True)
        print(f"Using version tag: {version}")
        release_tag(version, dry_run=args.dry_run, force=args.force, yes=args.yes)
    else:
        version = resolve_version(args.version, for_tag=False)
        if version:
            print(f"Using version: {version}")
        build_msix(version, dry_run=args.dry_run)


if __name__ == "__main__":
    main()