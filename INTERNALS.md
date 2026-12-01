# Dockyard

A self-hosted dashboard for managing Docker Compose stacks and CI/CD builds across multiple remote servers (dev, test, stage, prod). All container actions run over SSH — no agent required on the target machine.

---

## Architecture

```
Browser (React)
    │  HTTP / WebSocket
    ▼
Express Backend  (Node.js, port 3001)
    │  SSH (ssh2 library)
    ▼
Remote Server  (docker / docker compose)
    ├─ docker-compose.yml
    └─ .env  (optional, for tag variables)
```

**Data store:** SQLite (`data/dashboard.db`) — stores server credentials, stack paths, deploy history, notification targets, and app config.  
**SSH connections:** One persistent connection per environment, cached in memory and reused across requests. Reconnects automatically on drop.

---

## Setup

### 1. Install

```bash
git clone <this-repo> && cd dockyard
npm run install:all
```

### 2. Configure

```bash
cp config.example.json config.json
```

On first start, `config.json` is automatically migrated into SQLite and renamed to `config.json.bak`. After that, all changes go through the **Settings** UI.

### 3. SSH Keys

For servers using key-based auth (stage, prod), place `.pem` files in `secret-keys/` (gitignored) and set `privateKeyPath` in config. Keys must be OpenSSH PEM format — convert `.ppk` files with PuTTYgen first.

### 4. Run

```bash
npm start          # backend :3001 + frontend :3000 (hot reload)
```

---

## Configuration Reference

```json
{
  "servers": {
    "dev": {
      "host": "10.0.20.x",
      "ssh": { "username": "root", "password": "yourpassword" },
      "composeStacks": [
        { "name": "Main", "path": "/home/docker/docker-compose.yml" }
      ]
    },
    "stage": {
      "host": "x.x.x.x",
      "dockerCompose": "docker-compose",
      "ssh": { "username": "ec2-user", "privateKeyPath": "secret-keys/stage.pem", "passphrase": "" },
      "composeStacks": [
        { "name": "Main", "path": "/home/ec2-user/app/docker-compose.yml" },
        { "name": "Admin", "path": "/home/ec2-user/admin/docker-compose.prod.yml" }
      ]
    }
  },
  "gitlab": { "token": "glpat-XXXX" },
  "projects": {
    "frontend": { "name": "Frontend", "repo": "https://gitlab.example.com/org/frontend.git", "buildScript": "frontend-build.sh" }
  }
}
```

| Field | Description |
|---|---|
| `servers[].dockerCompose` | Use `"docker-compose"` for older servers without the compose plugin. Default: `"docker compose"` |
| `servers[].composeStacks` | One or more compose files to manage on that server |
| `gitlab.token` | GitLab PAT with `read_repository` scope |
| `projects[].buildScript` | Filename inside `scripts/` to run during builds |

---

## Managed vs Unmanaged Containers

A container is **managed** when it has this label in its compose definition:

```yaml
services:
  backend:
    image: myrepo/backend:prod-14
    labels:
      - "com.dockyard.managed=true"
```

Managed containers get the full action set (update tag, edit env, restart, etc.). Unmanaged containers are visible but dimmed — you can only view logs and env vars.

---

## Action Flows

Every UI action sends an HTTP POST to the backend. The backend opens (or reuses) an SSH connection and runs real shell commands on the remote server. Here is exactly what runs for each action.

---

### Load Dashboard (Refresh)

A server's stacks are of two kinds:

- **Manual stacks**, registered in Settings (`compose_stacks.auto = 0`; the path is one compose file, never split on commas). They work exactly as before stack detection.
- **Detected stacks** (`auto = 1`), inserted by the poll for every other compose project found on the host.

**What runs on the remote server:**

```bash
# 1. For each manual stack: its containers, as before
docker compose -f "/path/to/docker-compose.yml" ps --all --format json

# 2. Every container on the host (running + stopped)
docker ps -a --no-trunc --format "{{.ID}}"

# 3. Inspect them all in a single call: image, env vars, labels, state
docker inspect "id1" "id2" ...
```

All commands share the server's one SSH connection; `ssh.exec` runs at most 8 channels on it at once and queues the rest (sshd allows 10 sessions per connection by default). An open log stream holds one of those slots until it ends or its socket closes.

A poll that fails (503) also forgets which stacks had containers, so a Settings Remove made before the next good poll hides a detected stack instead of deleting it.

A container removed between 2 and 3 (e.g. during a recreate) makes `docker inspect` exit 1, but it still prints the others: that output is used. Output that does not parse lists everything again once; if that fails too the poll fails (503) with the parse error, the output's length and the first line of inspect's stderr, never the output itself (it holds env vars and args).

**Manual stacks** get exactly the containers their `compose ps` lists, merged with the inspect data (a container two manual stacks list shows under both, as before). A manual stack with no containers still shows, empty, so a stack can be registered before it is started.

If a manual stack's `compose ps` fails:
- the poll gives each `compose ps` 30 seconds (not the 15-minute limit of deploy commands); a timeout is not retried; any other failure without an exit code (a channel that could not open, or output that does not parse) is retried once;
- the error shown is the line that explains it, skipping Compose warnings printed before it;
- the stack shows that one line, with no containers (the full text goes to the server log, and the first line is kept as the row's `last_error`, shown in Settings, also for a hidden stack); the rest of the dashboard still loads;
- containers carrying that stack's compose file are left out on that poll (they may be its containers);
- detected groups still show, but if the failure has an exit code (e.g. the file was deleted) and the stack is not hidden, no row is inserted that poll for a group in the same directory (its first file's directory or its `working_dir` is the stack file's directory). Other groups get their rows as usual.

**Every other container** is grouped by the labels Docker Compose puts on it (`backend/services/stacks.js`):

| Label | Used for |
|---|---|
| `com.docker.compose.project.config_files` | **Half the stack key.** The compose file list (`a.yml,b.yml` for a multi-file stack); relative paths are resolved against the working dir. Only absolute `.yml`/`.yaml` paths are accepted; anything else is standalone |
| `com.docker.compose.project.working_dir` | Resolving relative `config_files` |
| `com.docker.compose.project` | **The other half of the key**, stored on the detected row and passed as `-p`. Two compose files under one project name are two stacks; one file run as two projects is two stacks too. A detected row from before the project was recorded takes the first project seen |
| `com.docker.compose.service` | The service name used by every action |

- The first time a (file list, project) is seen, a detected row is inserted, named after the directory of the (first) file (e.g. `beta`; `app/docker-compose.prod.yml` when two files in one directory would both be `app`; `infra (myproject)` when the same file list already has a stack under another project). Until its row exists a group shows with its default name. A detected row with no containers is not shown (it comes back if its containers do).
- A manual stack owns its compose file: a container with that file that its `compose ps` did not list is standalone, never detected, so a detected row for the same file (even a hidden one) gets no containers and is not shown.
- Containers without a usable file label are **standalone**.
- Rows are overrides: display name, version info, order (`position`) and `hidden`. A **hidden** stack is left out together with its containers (they do not move to standalone). With two manual rows for one file, or two detected rows for one (file list, project), the oldest wins.
- Each stack in the response carries `id`, `index` (position among the server's rows in id order), `project` (detected stacks) and `error` (a manual stack whose ps failed). Containers get `stackId` (the row), `stackPath` (the row's path), `stackName`, `serviceName`, `hasVersionInfo`.

**Commands.** A manual stack runs exactly as before: `docker compose -f "<path>" ...`, no `-p`. A detected stack runs with its project and every file, in order: `docker compose -p "letsencrypt-docker-compose" -f "/home/ec2-user/stacks/infra/docker-compose.yml" restart nginx`. The `-p` makes a stack started with `-p` resolve to its own project; every file is passed because a command with only some of a multi-file stack's files would recreate containers without the others' settings. On a multi-file stack Restart, Up, Force Recreate, Pull & Recreate, Stop, logs and build info work; the file edits (Update Tag, Update Env, Managed toggle, Add Service) are refused ("This stack uses several compose files (...); Dockyard only edits single-file stacks. Edit it by hand.").

**Addressing a stack.** Action routes take the row's exact `stackPath` plus the `stackId` the dashboard sends. With a `stackId`, that row must still exist with that path; otherwise the request is refused with 409 ("This stack changed since the page loaded; refresh and try again"), since another project may own the file now. Only a request without a `stackId` (an older client) falls back to the row with that path, a manual one first (one file can be a manual stack and a detected stack of another project). Add Service takes `POST /api/services/:env/id:<row id>` (the dashboard sends the id); an absolute path or a plain index into the rows in id order still works (`resolveStackRef` in `services/stacks.js`).

---

### Build info (version info)

Fetched on demand when the drawer's Build info tab opens:

```bash
docker inspect --format '{{json .Config.Labels}}' "container-name"
# manual stack: is the container one of its `compose ps` containers?
docker compose -f "/path/to/docker-compose.yml" ps --all --format json
# manual stack
docker compose -f "/path/to/docker-compose.yml" exec -T "service" cat "/app/git.properties"
# detected stack: its project and every compose file
docker compose -p "project" -f "/srv/app/docker-compose.yml" -f "/srv/app/docker-compose.prod.yml" exec -T "service" cat "/app/git.properties"
```

First the container must belong to the requested stack: for a manual stack its `compose ps` lists it; for a detected stack its labels carry the stack's file list **and** project. Otherwise the request is refused (404 "<container> is not part of this stack") before either source below is used.

Where the file is comes from, in order:
1. the container's labels `com.dockyard.version-info.path` and `com.dockyard.version-info.format` (`json` or `properties`; without a format, a path ending in `.json` is json). The path must be absolute and named `git.properties`, `build-info.json` or `version.json`; any other path or format is ignored. Labels are read from the container on the server, never from the request, and only used when the container's service label is the requested service;
2. the stack row's `version_info_json` (`{ "service": { "path", "format" } }`, edited in Settings).

The poll sets `hasVersionInfo` with the same rule, from the labels it already has.

---

### Update Tag  `Tag` button

Clicking the image tag badge opens a modal where you enter a new tag. On save:

**Case A — tag is hardcoded in `docker-compose.yml`** (e.g. `image: myrepo/backend:prod-13`):

```bash
# 1. Read the compose file
cat "/path/to/docker-compose.yml"

# 2. Backend rewrites the image line: myrepo/backend:prod-14
#    The content goes over stdin, never on the command line
(write) "/path/to/docker-compose.yml"     # content sent on stdin (see "How files are written")

# 3. Pull new image + recreate the container
docker compose -f "/path/to/docker-compose.yml" up -d --pull always --force-recreate "service-name"
```

**Case B — tag comes from a `.env` variable** (e.g. `image: myrepo/backend:${BACKEND_TAG}`):

```bash
# 1. Read both files
cat "/path/to/docker-compose.yml"
cat "/path/to/.env"

# 2. Backend rewrites only the variable in .env: BACKEND_TAG=prod-14
(write) "/path/to/.env"     # content sent on stdin (see "How files are written")

# 3. Pull new image + recreate
docker compose -f "/path/to/docker-compose.yml" up -d --pull always --force-recreate "service-name"
```

The mode is detected from the tag itself: Case B only when the image ends with a variable reference after the last `:` (`:${TAG}`, `:${TAG:-latest}`, ...). An image like `${REGISTRY}/app:1.2` has a literal tag, so Case A edits `1.2` in the compose file and leaves `REGISTRY` alone. An image with no tag (`host:5000/app`) is refused. The image is read with the same YAML parser the edit uses, so an image inherited through `<<` is found: in Case B its `.env` variable is updated; in Case A it is refused ("image of X is inherited through '<<'; edit it by hand"). An image that carries an anchor (`image: &img ...`) used by another service through `*img` is refused too ("image of X is shared through anchor &img with other services; edit it by hand"), since editing it would retag the other service as well.

After success: the old and new tag are saved to deploy history, and a notification is sent if configured.

---

### Update Environment Variable  `Env` button

Opens the env panel. On save:

**Case A — variable is defined inline** in `environment:` block of the compose file:

```bash
cat "/path/to/docker-compose.yml"
# Backend edits KEY=VALUE in place (or appends it); comments and anchors in the file are kept.
# A bare `- KEY` entry (or map `KEY:` with no value) is filled by Compose from .env, so it is handled as Case B: KEY is written to .env.
# The value is literal: every `$` is written as `$$`, so the container gets exactly what was typed.
(write) "/path/to/docker-compose.yml"     # content sent on stdin (see "How files are written")
docker compose -f "/path/to/docker-compose.yml" up -d "service-name"
```

**Case B — variable uses `${VAR}` or `$VAR` syntax, or is a bare `- KEY`** (sourced from `.env` file):

```bash
cat "/path/to/.env"
# For KEY=${OTHER} (or KEY=$OTHER) the backend rewrites OTHER in the .env file (the variable the entry references).
# Plain values ([A-Za-z0-9_./:@,+=%-] only) are written as is; anything else is single-quoted (OTHER='p$ss #1'),
# which Compose reads literally. If the file sets OTHER more than once, the last line (the one Compose uses) is updated;
# `export OTHER=...` and `OTHER = ...` lines are recognised.
(write) "/path/to/.env"     # content sent on stdin (see "How files are written")
docker compose -f "/path/to/docker-compose.yml" up -d "service-name"
```

**Refused (nothing is written, the error says what to edit by hand):**
- An entry that is a YAML alias, or a key the map inherits through `<<` (adding it would hide the inherited value). Other keys of a map that has a `<<` are its own and can be edited; a service with `<<` can get a new `environment`/`labels` as long as the merged defaults do not define one.
- A node that carries an anchor another service uses through an alias: the service itself, its `environment`/`labels` block, or the entry: "… is shared through anchor &name with other services; edit it by hand".
- A value that mixes literal text or several variables (`KEY=jdbc://${HOST}:${PORT}`, "KEY mixes literal text or several variables (HOST, PORT)"): the error names only the referenced variables, never the value (it may hold a password).
- A `.env` value containing a single quote or a backslash: no quoting reads it back the same in every Compose v2 version.
- A `.env` variable whose current quoted value continues on the next lines: "VAR spans several lines in .env; edit it by hand".
- A rewrite that, read back, would change anything other than the edited entry (for example a YAML 1.1 number like `mode: 0440` changing meaning): "Rewriting the compose file would change other settings too; nothing was written."

> **How files are written:** the content is sent on the command's stdin, so it never appears on a command line (where any user of the server could read it with `ps`). It first lands in a private temp file (`mktemp`, mode 600, in `$TMPDIR`); only if its byte count equals what was sent is the current file saved to a second temp file and the new content copied into the target in place (`cat "$tmp" > "<path>"`); if that copy fails part-way, the saved content is put back. Both temp files are then removed. A dropped connection therefore never leaves the target empty or cut short ("short write: ..." error), and the target keeps its owner, group, mode, hard links and bind mounts; a symlinked target is written through. Needs only POSIX tools (`mktemp`, `cat`, `wc`, `tr`) and a writable `$TMPDIR`. The exact command is under "Writing a file (all modifications)" below.

> **One action per stack at a time:** Update Tag, Update Env, the Managed toggle and Add Service hold an in-process lock per host and stack directory (the compose file and its `.env`; env rows whose host text matches, ignoring case and spaces, share it) from the first read to the end of `up` and any rollback. A second action on the same stack waits for the first to finish instead of working from a stale read. The lock only covers this Dockyard process; edits made by hand on the server meanwhile are not serialised. SSH commands are abandoned after 15 minutes by default ("Command timed out after 900s and was abandoned; check the server"); the check and `up` have their own waits (see the time limits below: 120s and 960s by default). The connection sends keepalives, so a hung `up --pull` cannot hold the lock forever.

> **Time limits for the check and `up`:** these run under the server's own `timeout` (GNU coreutils): `timeout --kill-after=30s 60s docker compose ... config -q` and `timeout --kill-after=30s 900s docker compose ... up -d ...`, so the server itself stops a hung command. When that happens (exit 124 or 137) the files are rolled back as for any failed step and the error says "Exit 124: probably stopped by the server's Ns timeout" ("probably": a command killed for another reason, e.g. out of memory, can also exit 137). Dockyard waits 60s longer than the server limit; if the server still has not answered, it cannot know whether `up` finished, so it does **not** roll the files back: the error starts "Deploy outcome unknown" and says to check the stack and its files. The stack lock is released either way. A server without the `timeout` command fails these steps with "timeout: command not found" (nothing deployed, files restored).

> **Validate and roll back (Update Tag, Update Env, Managed toggle, Add Service):** after writing, the backend runs `docker compose -f "/path/to/docker-compose.yml" config -q` before `up`. If that check or `up` fails, the files it wrote get their previous content back (a `.env` it created is removed) and the error is returned. A file whose content is no longer what this action wrote (another action changed it meanwhile) is left as is, and the error names it. Only files are rolled back: containers that `up` already recreated before it failed keep the new settings, so check the running stack. A `.env` counts as missing only when it does not exist and its directory exists and can be entered (decided by an exit code, not the text of an error message); a directory that is missing or not accessible is an error, not a missing file; a `.env` that exists but cannot be read, or a `.env` that is a symlink to a missing file, aborts the action before anything is written.

---

### Restart  `↻` button

```bash
docker compose -f "/path/to/docker-compose.yml" restart "service-name"
```

Signals the running container to stop and start again. Does not pull a new image. Does not recreate.

---

### Up / Start  `▶` button

```bash
docker compose -f "/path/to/docker-compose.yml" up -d "service-name"
```

Starts a stopped container. If the image has changed since last `up`, Docker will use the new image definition.

---

### Force Recreate  `⚡` button

```bash
docker compose -f "/path/to/docker-compose.yml" up -d --force-recreate "service-name"
```

Destroys and recreates the container from its **current image on disk** — does **not** pull from the registry. Useful when you've changed env vars or the compose config.

---

### Pull & Recreate  `⤓` button

```bash
# Step 1 — pull the latest image for the current tag from the registry
docker compose -f "/path/to/docker-compose.yml" pull "service-name"

# Step 2 — recreate the container with the newly pulled image
docker compose -f "/path/to/docker-compose.yml" up -d --force-recreate "service-name"
```

Used when the tag is mutable (e.g. `latest`, a branch name, or a rolling tag). Pulls whatever the registry currently has for that tag, then recreates.

---

### Stop  `■` button

```bash
docker compose -f "/path/to/docker-compose.yml" stop "service-name"
```

Stops the container without removing it.

---

### View Logs  `Logs` button

Uses a **WebSocket** connection (`ws://localhost:3001`). The backend runs:

```bash
docker logs "container-name" --tail 200 --follow
```

Each line is streamed to the browser in real time. Closing the panel closes the SSH exec channel and stops the stream. The stream holds one of the connection's 8 channel slots (see Load Dashboard) until it ends or the socket closes.

---

### Add Service  `+` in stack header

Fill out the form (name, image repository, tag, restart, ports, environment rows, optional Traefik routing) → **Preview** → **Create service**.

**Preview** sends the same request with `dryRun: true`: the backend reads the compose file (and the `.env` when something goes in it), plans the change exactly as it would write it, and returns the new service block and the `.env` lines. Secret values are masked (`********`) by the backend and again by the dialog. Nothing is written, no check or `up` runs, and the stack lock is **not** taken: a preview reads the files without it, so it can see them mid-way through another action. Only **Create service** holds the lock (below). The form is disabled while a request runs. Any edit drops the preview, and a preview answered after an edit is discarded; **Create service** sends exactly the body that was previewed, plus the preview's `snapshot`: `<files hash>.<request digest>`. The files hash covers the compose file, the `.env` and the other files that share it; the request digest is an HMAC (keyed per backend process, so a secret value cannot be guessed from it; a restart only means Preview again) of the stack (server id, stack row id, compose path) and the normalised service definition: name, image, tag, ports, restart, every environment row (key, value, secret flag) and the Traefik settings. `dryRun` must be `true` or `false` (anything else: 400), and `snapshot` a string. Create first checks the request digest, before reading anything: a body or stack that differs from the previewed one is refused with 409 "This request differs from the preview; nothing was written. Preview again". It then re-reads the files under the lock and is refused when they no longer match the files hash: 409 "The stack's files changed since the preview; nothing was written. Preview again". A refusal (duplicate name, `.env` collision, ...) already shows up at Preview, and so does the note when an existing `.env` will be made private (below).

```bash
# 1. Read the compose file
cat "/path/to/docker-compose.yml"
#    Only when the tag or a secret may go into .env:
#    - detected stack: check that its containers run from the compose file's directory
docker ps -a --filter "label=com.docker.compose.project=<project>" --format '{{.Label "com.docker.compose.project.working_dir"}}'
#    - read the .env as for Update Env (missing is fine: it is created in step 4; a symlink
#      to a missing file refuses the action)
cat "/path/to/.env"
#    When something may go into .env or Traefik is on: every other compose file of the directory
cat "/path/to/docker-compose.other.yml"

# 2. Read the compose file (and .env) once more; anything changed since step 1 refuses the action
cat "/path/to/docker-compose.yml"

# 3. Only now, when a secret goes into an existing .env that is not 600 (group/other can read it,
#    or the owner cannot write it, e.g. 400), set it to 600 (if stat or chmod fails, nothing is
#    written and the action is refused)
stat -L -c %a "/path/to/.env"                           # e.g. 644; -L: a symlink's target, which chmod changes
chmod 600 "/path/to/.env"

# 4. Write the compose file with the new service, then the .env with the new lines.
#    Right before the .env write it is (re)set to 600: always when it is new, and when a
#    secret goes into an existing one (step 3 may be stale by then).
(write) "/path/to/docker-compose.yml"     # content sent on stdin (see "How files are written")
touch "/path/to/.env" && chmod 600 "/path/to/.env"
(write) "/path/to/.env"     # content sent on stdin (see "How files are written")

# 5. Check the whole stack before starting anything (a detected stack gets -p <project>)
docker compose [-p <project>] -f "/path/to/docker-compose.yml" config -q

# 6. Start the new service
docker compose [-p <project>] -f "/path/to/docker-compose.yml" up -d "new-service-name"
```

For a **detected** stack, steps 5 and 6 carry its compose project (`-p <project>`, from its containers' label) like every other command on it; a manual stack runs without `-p`, as before. A detected stack started from several compose files is refused (see **Commands** under Load Dashboard). A detected stack reads its `.env` from its project working directory, but Dockyard writes the `.env` next to the compose file, so its `.env` is only used when its containers' `com.docker.compose.project.working_dir` equals the compose file's directory. When it differs, or cannot be known (no project, no containers), the stack's `.env` is treated as unusable (see **When the .env cannot be used** below). A service with everything inline needs no `.env` and is not checked.

If the check or `up` fails, **both** files get their previous content back (a `.env` this action created is removed) and the error is returned (see **Validate and roll back** under Update Environment Variable). The exception is an `up` that the server does not answer in time: then nobody knows whether it finished, so the files are left as written ("Deploy outcome unknown ...") and need checking by hand. A `chmod 600` is never undone: when step 3 changed the mode and the write is then rolled back, the error ends with "/path/to/.env was set from mode 644 to 600 before the write and stays 600." Create holds the stack lock from step 1 to the end of `up` and any rollback; a preview does not take it. When step 3 changed the mode, the result says so (".env was mode 644; it was set to 600 because it now holds secrets." — or "so the secret can be written" for a mode like 400 the owner cannot write). Step 2 catches edits made on the server outside Dockyard between the read and the write (the lock only keeps out this Dockyard process): 409 "The stack's files changed while Add Service was running; nothing was written. Try again" (also 409 when a compose file sharing the .env changed); no chmod has happened then.

What goes where (`<SERVICE>` is the service name upper-cased, every character other than `A-Z0-9` turned into `_`; `beta-backend` → `BETA_BACKEND`):

| Input | docker-compose.yml | .env |
|---|---|---|
| Image repository + tag | `image: <repo>:${TAG_<SERVICE>}` (the repository is written as typed, so `${IMAGE_HOST}/app` stays a variable reference) | `TAG_<SERVICE>=<tag>` |
| Env row, **secret** on | `KEY=${<SERVICE>_<KEY>}` (`<KEY>` upper-cased the same way) | `<SERVICE>_<KEY>=<value>`, quoted like Update Env (plain values as is, others single-quoted) |
| Env row, secret off | `KEY=value`, literal: `$` is written as `$$` | — |
| Traefik section on | `traefik.*` labels (below) | — |
| always | `container_name: <name>`, `restart`, label `com.dockyard.managed=true` | — |

A row is **secret** by default when its key matches `PASS|SECRET|KEY|TOKEN|DSN` (case-insensitive); the user can flip it per row. Update Tag on the new service then takes the `.env` path (Case B), since the image ends with `:${TAG_<SERVICE>}`.

**When the .env cannot be used**, nothing new is written to it: the tag is written inline (`image: <repo>:<tag>`, so Update Tag later edits it in the compose file), non-secret rows stay inline as always, and only **secret** rows are refused: "This stack's .env cannot hold secrets safely: <why>; nothing was written. Keep DB_PASSWORD inline (turn "secret" off), or add it by hand". The preview shows a note: "The tag is written inline (image: reg/app:1) because <why>." The reasons: a service loads the `.env` whole through `env_file` (below), or a detected stack's working directory is not confirmed (above).

**`.env` variables are only ever added**, never overwritten and never shared, so a new service cannot change what another service reads. Messages name the variable only, never a value.

The checks below cover every compose file that reads this `.env`: the stack's own and every file of every other stack row on the same host (any env row whose host text matches; manual or detected; all files of a detected multi-file stack) that has a compose file in the same directory. Those are read inside the stack lock (when something goes into `.env` or a Traefik router is added); one that cannot be read refuses the action when something goes into `.env` ("Cannot read X, which shares this stack's .env, so nothing was written"), and is only skipped and noted (like other stacks' files below) when nothing does. Compose files in that directory that are not configured in Dockyard are not seen.
- Every other service owns the names `TAG_<P>` and `<P>_<anything>`, where `<P>` is its `<SERVICE>` part, whether it uses them yet or not. A variable this request would write must not fall in one: `my_app`'s `TAG_MY_APP` is `my-app`'s; `my` + key `APP_PASSWORD` gives `MY_APP_PASSWORD`, which `my-app` owns; `backend-worker` + `PASSWORD` gives `BACKEND_WORKER_PASSWORD`, which `backend` owns; any `TAG_X` falls under a service named `tag`. "BACKEND_WORKER_PASSWORD could also be a variable of service backend (it owns TAG_BACKEND and BACKEND_...); nothing was written. Choose another service name or key". Only written variables count: a tag-only `backend-worker` (`TAG_BACKEND_WORKER`) next to `backend` is fine.
- A variable that a compose file already reads anywhere (`${VAR}`, `${VAR:-x}`, `${VAR-x}`, `${VAR:?x}`, `$VAR`, or a bare `- VAR` / `VAR:` entry under `environment` or `build.args`; `$$VAR` is a literal) is refused, whether `.env` sets it or not: "TAG_X is already used by service web in this stack; nothing was written. Choose another service name".
- When any service loads the stack's `.env` whole through `env_file` (a string, a list, or the long form `{ path: ... }`; `.env`, `./.env` or the absolute path, resolved against the stack directory), that service would receive every new variable, secrets included, as container environment. So the `.env` counts as unusable (see **When the .env cannot be used**): the tag goes inline and secret rows are refused ("... service legacy loads it through env_file, so every new .env variable would reach it too ..."). This shows at Preview. An `env_file` path built from variables (`${ENV_DIR}/.env`, `$ENV_FILE`) may resolve to the stack's `.env`, so it counts as loading it. An `env_file` naming any other file is not affected.
- Not set in `.env` → appended. "Set" means any line Compose's `.env` reader takes as an assignment: `NAME=v`, `export NAME=v`, `NAME = v` and `NAME: v`.
- An existing **secret** variable is always refused with the same message, whatever its value ("X is already set in .env; nothing was written. ..."), so a dry run cannot confirm a guessed value.
- An existing `TAG_<SERVICE>` that nothing references is reused (left alone; the preview marks it "already set, reused") only when its raw text reads as the tag: exactly what would be written, or the tag in single quotes. Anything else (another value, double quotes, an unquoted `$`) is refused: "TAG_X is already set in .env to a different value; nothing was written. Rename the service or remove TAG_X from .env by hand".

**Traefik section** (off by default; off = internal service, no Traefik labels): hosts (comma list), optional path prefix, container port, middlewares (`cors-open@file`, `gzip@file`, `body-limit@file`, `strip-api@file`; `body-limit` is on by default, `strip-api` can only be picked with a path prefix). The router and the Traefik service are named after the compose service. Labels, in this order:

```yaml
    labels:
      - com.dockyard.managed=true
      - traefik.enable=true
      - traefik.http.routers.beta-backend.rule=(Host(`beta.stage.namaa.io`) || Host(`origin.beta.stage.namaa.io`)) && PathPrefix(`/api/`)
      - traefik.http.routers.beta-backend.entrypoints=websecure
      - traefik.http.routers.beta-backend.tls=true
      - traefik.http.routers.beta-backend.middlewares=cors-open@file,body-limit@file,strip-api@file
      - traefik.http.services.beta-backend.loadbalancer.server.port=9901
```

One host gives ``Host(`a`)``; several are joined with `||` (in parentheses when a path prefix follows). Without a path prefix there is no `PathPrefix`; with no middleware picked there is no `middlewares` label. Middlewares are always chained in the order cors-open, gzip, body-limit, strip-api, whatever order they were ticked in. No `networks:` key is written, so the service joins the stack's default network only: Traefik can reach it only when that default network is one Traefik is attached to (for example a stack whose default network is the shared external one).

**Refused (400 before anything is read, or an error before anything is written):**
- A name that already exists in the stack, also one the `services` map gets through `<<` ("Service X already exists in this stack"). Names are compared as written: under YAML 1.1 an unquoted `on:`, `yes:`, `null:` or `1:` key parses as a boolean, null or number, and still counts as the service `on`, `yes`, `null` or `1`.
- A Traefik router or service name that another service of this stack, or of a compose file in the same directory, already declares in its labels ("Traefik router X is already used by service Y in this stack" / "... by service Y of /path/other.yml"), or that any container on the host already carries (`docker ps -a` labels, any stack or directory: "Traefik router X is already used by container C on this server"), or that a service in the compose file of any other stack row on the same host declares (every env row whose host text matches, ignoring case and spaces, so an IP and a hostname of one machine do not match; a file in this stack's directory under another env row counts too; it counts even with no container: never started, brought down, or its start timed out): "Traefik router X is already used by service Y of /path/other.yml. Choose another service name." A file there that the server refuses to read (exit status: a stale row whose directory was removed, another user's directory) or that cannot be parsed ("invalid YAML", or "too many YAML aliases": more than 10000 alias expansions, so a "billion laughs" file cannot stall the backend; the same bound applies to the files sharing the `.env`) does not block the action: it is skipped and named in the note with the reason ("Could not read /a.yml (exit 1: cat: Permission denied); could not parse /b.yml (invalid YAML), so Traefik router X was not checked there; check by hand ..."; the reason is the exit code and stderr, never the command's output), in the Preview and in Create's answer. The files sharing the `.env` and these (and the `docker ps` checks) run with a 30s limit each, since the locks are held meanwhile. The whole scan of other stacks has a 60s budget: a file whose read has not started by then is skipped and noted ("not read: the time for the router check ran out"). Right before the write, Create reads the other stacks' files it checked once more; one changed meanwhile (edited on the server) refuses the action with 409 "X changed while Add Service was running, so the Traefik router check may be stale; nothing was written. Try again". A read that times out or a broken channel is not a fact about the file and refuses the action ("Cannot read X to check Traefik router Y, so nothing was written: ..."). The files are read in parallel (at most 8 at once per connection). Since router names are global on the host, a Create with Traefik also holds a per-host router lock (env rows with the same host share it) around this check and the deploy, so two stacks cannot both pass the check for the same name; it is always taken outside the stack lock (one fixed order, no deadlock). The Preview snapshot also covers whether the stack's `.env` can be used, so Create is refused if that changed since the preview.
- A repository that already carries a tag or digest (`:` or `@` in its last path segment, outside `${...}`); a tag outside Docker's `[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}`.
- Env keys outside `[A-Za-z_][A-Za-z0-9_.-]*`, a key given twice, two secret keys that map to the same variable (`db.pass` and `DB_PASS`), a secret value with a newline, a single quote or a backslash (the last two as for Update Env), and secret rows for a service name starting with a digit (it would make an invalid variable name).
- Traefik: hosts that are neither a string nor a list of strings, no host, a host that is not a hostname (letters, digits and `-` in each dot-separated label), a path prefix not matching `/[A-Za-z0-9._~/-]*`, a port outside 1–65535, an unknown middleware, `strip-api@file` without a path prefix, and a service name with a dot (it would split the label key).

The older request shape (`image` with its tag, `environment` as `{ KEY: value }`) is still accepted and writes everything inline. Two differences from before: the managed label is written in list form (`- com.dockyard.managed=true`) like the rest, and the request is validated more strictly (env values and ports must be strings, `restart` must be a plain policy such as `on-failure:3`).

---

### Bulk Actions

Selecting multiple containers and clicking a bulk action (restart / up / force-recreate / update-tag) sends one HTTP POST per container in sequence. Each follows the same flow as the individual action above.

---

### Build & Push  (Build view)

Runs **locally on the dashboard server** — not over SSH.

#### Dynamic parameterized builds

Projects and their build parameters are configured in **Settings → Build Projects** and stored in SQLite (`app_config.projects`). There is no hardcoded project list — the UI renders forms dynamically from the stored param schemas.

Each project has:
- `name` — display name
- `repo` — Git clone URL
- `buildScript` — filename inside `scripts/` to run
- `params[]` — array of parameter definitions

Each param has:
- `name` — display label
- `type` — `string`, `select`, `checkbox`, or `multiselect`
- `flag` — CLI flag template, e.g. `"-e %s"`, `"-m %s"` (supports `%s` placeholder)
- `default` — default value
- `options` — array of `{ label, value }` for select/multiselect types

When the user clicks **Build**, the frontend collects form values and converts them to CLI args using the `flag` template. For example, a `multiselect` param with flag `"-m %s"` and selected values `["apis", "events"]` produces args `["-m", "apis", "-m", "events"]`.

#### Build execution

**Step 1 — clone (first time only):**
```bash
git clone "https://oauth2:<gitlab_token>@gitlab.example.com/org/repo.git" repos/<project>/
```

**Step 2 — checkout the selected branch:**
```bash
git checkout -B <branch> origin/<branch>
```

**Step 3 — run the build script** with the assembled args, streaming output line-by-line to the browser:
```bash
bash scripts/<buildScript>.sh -e prod -m apis -m events -t v2.1.0
```

Build scripts are **user-provided** and gitignored (`scripts/*-build.sh`). Only `aws-sg.sh` is tracked. Each script typically runs `docker build` + `docker push`. The browser shows live output until the script exits, then reports the exit code.

---

## SSH Connection Lifecycle

```
First request for env "prod"
  → new ssh2 Client connects to host (password or PEM key)
  → stored in memory: connections["prod"]

All subsequent requests for "prod"
  → reuse the existing connection (no re-handshake)

Server reboots / connection times out
  → "close" event fires → removed from cache
  → next request triggers a new connect()
```

Authentication options (tried in order):
1. Inline private key (base64, stored in DB via Settings UI)
2. Private key file at `privateKeyPath`
3. Password

---

## Database Tables

| Table | Purpose |
|---|---|
| `servers` | One row per environment — host, SSH credentials, docker compose command |
| `compose_stacks` | Compose stacks per server: registered by hand (`auto = 0`, one compose file), or inserted by the poll for a detected compose file list (`auto = 1`). Holds the display name, `version_info_json`, `hidden`, `position` and, for detected rows, the compose `project` (manual rows never use it). A Settings save matches entries to rows by id first, then entries without an id by normalised path, and updates them in place, so ids stay stable. It deletes only rows the form knew about: a manual row in `knownIds` left out of the save, or a row in `deletedIds`; a stack detected after the form was opened is never deleted. Refused with 400: two manual entries for one compose file, two detected rows for one (file list, project), and a manual entry (new, or a changed path) for the file of a detected stack, unless that detected stack is removed in the same save (`deletedIds`) to take it over. Refused with 409: an entry whose id no longer exists (a stale form), which is never inserted as a new row. Removing a detected stack (sent in `deletedIds`) deletes it only if the server's latest containers poll for that server, from the last two minutes, saw no containers for it, or if a manual entry of the same save takes its compose file (detected -> manual in one save); otherwise it is hidden instead, since it would be detected again. An entry without an id only matches a manual row by path. `last_error` holds the first line of a manual stack's last `compose ps` error |
| `deploy_history` | Append-only log of every action (tag changes, restarts, etc.) |
| `notifications` | Webhook / email targets, optional per-environment filtering |
| `app_config` | GitLab token, AWS SG config, build project definitions |

---

## How Files Are Modified on the Server

This section explains exactly how the backend reads and writes files on remote servers — no `sed`, no `grep`, no in-place regex substitution.

### Reading a file

```bash
cat "/path/to/docker-compose.yml"
```

`ssh.readFile()` just runs `cat` over SSH and returns the full string. No temp files, no streaming.

---

### Writing a file (all modifications)

Every write is one command (`ssh.writeFileCommand`), with the new content sent over the SSH channel's stdin (which is then closed). `N` is the content's byte length and the path is shell-quoted; this is the command, one step per line (it is sent joined with `; `):

```bash
cleanup() { if [ -n "$tmp" ]; then rm -f -- "$tmp"; fi; if [ "$keep" != 1 ] && [ -n "$bak" ]; then rm -f -- "$bak"; fi; }
tmp=; bak=; had=0; copying=0; keep=0
restore() { if [ "$had" = 1 ]; then cat "$bak" > '/path/to/file'; else rm -f -- '/path/to/file'; fi; }
unrestored() { if [ "$had" = 1 ]; then keep=1; printf '%s and restoring the previous content failed too; it is kept in %s\n' "$1" "$bak" >&2; else printf '%s and the half-written new file %s could not be removed\n' "$1" '/path/to/file' >&2; fi; }
onsignal() { trap '' HUP INT TERM PIPE; if [ "$copying" = 1 ]; then restore || unrestored 'interrupted while writing'; fi; cleanup; exit 1; }
trap onsignal HUP INT TERM PIPE
tmp=$(mktemp) || exit 1
bak=$(mktemp) || { cleanup; exit 1; }
if ! cat > "$tmp"; then cleanup; exit 1; fi
if [ "$(wc -c < "$tmp" | tr -d ' ')" != 'N' ]; then echo "short write: received a different size than the N bytes sent; the file was not changed" >&2; cleanup; exit 1; fi
if [ -e '/path/to/file' ]; then cat '/path/to/file' > "$bak" || { echo "could not save the current file before writing; it was not changed" >&2; cleanup; exit 1; }; had=1; fi
copying=1; if ! cat "$tmp" > '/path/to/file'; then if restore; then copying=0; if [ "$had" = 1 ]; then echo "writing failed part-way; the previous content was restored" >&2; else echo "writing failed part-way; the half-written new file was removed" >&2; fi; else keep=$had; copying=0; unrestored "writing failed part-way"; fi; cleanup; exit 1; fi; copying=0
cleanup; exit 0
```

1. **Stage:** stdin goes to a private temp file (`mktemp`: mode 600, in `$TMPDIR`; no write access to the target's directory is needed).
2. **Size check:** its byte count must equal `N` (`tr -d ' '` because some `wc` implementations pad the number with spaces). A dropped connection delivers fewer bytes, so the target is never left empty or cut short ("short write: ..." error).
3. **Save the current file:** when the target exists, its content is first copied to a second private temp file; if that fails, nothing is written.
4. **Copy in place:** `cat "$tmp" > target` rewrites the existing file, so it keeps its inode, owner, group, mode, hard links and bind mounts; a symlinked target is written through.
5. **Restore on failure:** if that copy fails part-way (disk full, I/O error), or the shell is killed while it runs (the `trap`, with `copying=1`), the saved content is put back; a target that did not exist before is removed. `copying` stays 1 while the failure path restores, so a signal then restores again instead of deleting the backup; the trap ignores further signals while it restores. If putting it back fails too, the error says so and the private backup is kept in `$TMPDIR` (its path is in the message, also when a signal interrupted the copy) instead of being deleted; for a file that did not exist before there is nothing to keep, and the message says the half-written new file could not be removed (or, when removing it worked, that it was removed). The trap is set before the temp files are created, so a signal between the two `mktemp` calls leaves none behind. Only a SIGKILL (which no trap can catch) can still leave it cut short. A write step that Dockyard stops waiting for (15 minutes; the content write or the touch/chmod before it) may still complete on the server afterwards, and the connection may be dead, so nothing is rolled back (a restore could be overtaken by the late write and leave the stack half-changed): the error starts "Write outcome unknown", says which files were fully written before it, and names the files to check by hand.
6. **Exit status:** both temp files are removed on every path except a failed restore (step 5 keeps the backup and prints its path), also when the shell is killed by a signal (a `trap` on HUP/INT/TERM/PIPE, so no copy of a `.env` is left in `$TMPDIR`; the restore runs before the message, so a closed stderr cannot stop it). sshd does not signal an exec without a pty when its channel closes (e.g. Dockyard's timeout), so such a shell simply finishes the write; only SIGKILL escapes the trap; the command exits 0 only when the new content is in place, 1 otherwise (the message is on stderr and fails the action).

Needs only POSIX tools (`mktemp`, `cat`, `wc`, `tr`) and a writable `$TMPDIR`.

**Why stdin?** The content is never part of a shell command, so quotes, dollar signs, newlines and backslashes need no escaping, and it never appears on a command line: command lines are visible to every user of the server (`ps`, `/proc/<pid>/cmdline`), and a `.env` holds secrets. The path is shell-quoted; a non-zero exit (e.g. permission denied) fails the write as before.

---

### How compose files are edited

The backend edits compose files with the `yaml` package's Document API, parsed with **YAML 1.1** meanings like Docker Compose's go-yaml (`mode: 0440` is octal 288, `yes` is a boolean; go-yaml's lack of sexagesimal numbers is kept, so `- 8080:80` stays a string). It **never uses regex or sed** on the YAML.

- **Changing one value** (a tag, an existing `KEY=VALUE`, an existing label): only that scalar is replaced in the original text, keeping its quoting; every other byte of the file stays the same.
- **Adding or removing an entry** (new env key, new label block, new service): the document is written back out. Comments, anchors and the file's indentation style are kept; a file with `\r\n` line endings keeps them.
- **Before anything is written**, the new text is parsed again and compared with the edited document. If any other setting would read differently, the action is refused ("Rewriting the compose file would change other settings too; nothing was written").
- Anchors, aliases and `<<` merges are only edited when no other service is affected (see the refusals under **Update Environment Variable**).

Example — updating `myrepo/backend:prod-13` to `prod-14` changes only the tag:
```yaml
services:
  backend:
    image: "myrepo/backend:prod-14"   # pinned   <- quoting and comment kept
```

---

### How `.env` files are edited

When the image or an environment entry references `${VAR}` / `$VAR`, the value lives in the `.env` next to the compose file, and the compose file is **not touched**.

1. Read it with one command: `cat` when it exists; when it does not and its directory exists and can be entered, it is created; any other case is an error
2. Find the lines that set the variable (`VAR=`, `export VAR=`, `VAR = `); the last one is the one Compose uses and the one rewritten. If there is none, `VAR=value` is appended
3. Write the value literally: plain values (`[A-Za-z0-9_./:@,+=%-]`) as is, anything else single-quoted (`VAR='p$ss #1'`); values with a single quote or a backslash are refused
4. All other lines, comments and blank lines stay as they were; write back with the staged write described under "Writing a file (all modifications)", the content on stdin

Example `.env` — before:
```
BACKEND_TAG=prod-13
FRONTEND_TAG=fe-22
```
After updating the tag to `prod-14`:
```
BACKEND_TAG=prod-14
FRONTEND_TAG=fe-22
```

---

### Adding a new service to `docker-compose.yml`

A name that already exists is refused. Otherwise a new key is added under `services` (the rest of the file is kept as above):
```yaml
services:
  new-service:
    container_name: new-service
    image: ${IMAGE_HOST}/new-service:${TAG_NEW_SERVICE}
    restart: always
    labels:
      - com.dockyard.managed=true
      # plus the traefik.* labels when the Traefik section is on (see Add Service)
    ports:
      - 8080:8080
    environment:
      - TZ=UTC                                  # inline: a `$` in the value is written as `$$`
      - DB_PASSWORD=${NEW_SERVICE_DB_PASSWORD}  # secret: the value is in .env
```
and in the `.env` next to it (only the lines that are not there yet):
```
TAG_NEW_SERVICE=stage-12
NEW_SERVICE_DB_PASSWORD='p$ss #1'
```
Then `config -q` and `docker compose up -d "new-service"` (see **Validate and roll back**).

---

### Summary table

| Operation | File(s) touched | How content is modified | Written via |
|---|---|---|---|
| Update tag (hardcoded) | `docker-compose.yml` | the tag in the image scalar is replaced in place | staged write, content on stdin (see "Writing a file") |
| Update tag (env var) | `.env` | last `VAR=` line rewritten (or appended) | staged write, content on stdin (see "Writing a file") |
| Update env var (inline) | `docker-compose.yml` | entry replaced in place, or added (`$` → `$$`) | staged write, content on stdin (see "Writing a file") |
| Update env var (env-file) | `.env` | last `VAR=` line rewritten (or appended), quoted when needed | staged write, content on stdin (see "Writing a file") |
| Add new service | `docker-compose.yml` (+ `.env`) | service added under `services`; tag and secret values appended to `.env` (never overwritten) | staged write, content on stdin (see "Writing a file") |

**Nothing uses `sed`, `awk`, `grep -i`, or in-place regex on the YAML.** `.env` lines are matched by variable name only.

---

## Project Structure

```
dockyard/
├── backend/
│   ├── server.js               # Express app + WebSocket setup
│   ├── db.js                   # SQLite init + config.json migration
│   ├── notes.js                # In-memory container notes
│   ├── routes/
│   │   ├── servers.js          # GET /:env/containers (list + inspect)
│   │   ├── containers.js       # POST actions: restart/up/stop/update-tag/update-env/pull-recreate
│   │   ├── builds.js           # GET branches, POST clone, POST build (streamed)
│   │   ├── services.js         # POST add service to compose stack (dryRun = preview)
│   │   ├── logs.js             # WebSocket log streaming
│   │   ├── history.js          # GET deploy history
│   │   ├── settings.js         # CRUD for servers, stacks, notifications, config
│   │   └── awssg.js            # AWS SG IP whitelist (streamed)
│   └── services/
│       ├── ssh.js              # SSH connection pool + exec/readFile/writeFile
│       ├── git.js              # Git clone / fetch / checkout / spawn build
│       ├── docker.js           # Parse docker inspect output + version info files
│       ├── stacks.js           # Group containers into stacks by compose labels; stack rows + version-info lookup
│       ├── compose.js          # Read & rewrite docker-compose.yml / .env files
│       ├── add-service.js      # Plan Add Service: service block, .env lines, Traefik labels
│       ├── stack-lock.js       # One compose/.env edit per stack directory at a time
│       ├── history.js          # Write deploy history rows to SQLite
│       └── notify.js           # Send webhook / email notifications
├── frontend/
│   └── src/
│       ├── AppShell.jsx        # Env polling, view routing, theme state
│       ├── api.js              # Fetch + streaming helpers
│       └── components/
│           ├── DashboardView.jsx
│           ├── ContainerRow.jsx    # Action buttons per container
│           ├── BuildView.jsx
│           ├── LogsPanel.jsx
│           ├── EnvPanel.jsx
│           ├── UpdateTagModal.jsx
│           ├── AddServicePanel.jsx
│           ├── BulkActionBar.jsx
│           ├── HistoryView.jsx
│           ├── SettingsView.jsx
│           └── settings/
│               ├── BuildProjectsTab.jsx  # Project + param schema editor
│               └── AwsTab.jsx            # AWS credentials + SG config
├── scripts/                    # Build scripts (run locally, *-build.sh are gitignored)
│   ├── aws-sg.sh               # AWS SG whitelist script (tracked)
│   └── *-build.sh              # User-provided build scripts (gitignored)
├── secret-keys/                # SSH keys — gitignored
├── data/                       # SQLite DB — gitignored
├── repos/                      # Cloned git repos — gitignored
├── config.example.json
└── package.json
```
