<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="assets/logo.png" width="112" alt="dsh-users-manage logo">
</p>

<h1 align="center">dsh-users-manage</h1>
<p align="center">One DSH server for your whole team.</p>
<p align="center">v0.1.0 · DSH 0.3.0-rc.2</p>

Run DSH on one server and let team members sign in from their browsers. Each member manages their own conversations and files. Administrators manage accounts, permissions and usage across the team.

[dthu528](https://github.com/dthu528) maintains this fork of [sunbigfly’s original project](https://github.com/sunbigfly/dsh-multi-user-service). Set per-model prices and per-member spending limits in USD. Members can upload files, open attachments and preview Office documents.

[Download v0.1.0 (.tgz)](https://github.com/dthu528/dsh-users-manage/releases/download/v0.1.0/dsh-users-manage-0.1.0.tgz) · [Release notes and test results](https://github.com/dthu528/dsh-users-manage/releases/tag/v0.1.0) · [Operations guide (Chinese)](docs/operations.md)

The plugin manages users and directory access. DSH provides the models, Skills, agent presets, tools, terminal and code execution.

## Features

- **Accounts.** Create accounts, invite members and assign administrators. Archive and restore accounts, or delete archived accounts while retaining conversations and files.
- **Permissions.** Assign models, tools, Skills, MCP servers, agent presets and directories per member. Tools support allowlists and blocklists. New accounts use blocklists by default. Select all filtered results across pages, apply bulk changes and review effective permissions.
- **Conversations and files.** Members use separate views for their conversations and files. Administrators can manage both across accounts. Right-click files in the side panel for more actions.
- **Execution tools.** Register command-line tools, scan configured tool-runner sources and manage permissions under **Shared environment**. Registered and discovered tools have separate pages. Select the info icon for help.
- **Workspace browser.** Install `dsh-browser` separately to let members and AI agents interact with the same page in a session. This plugin controls account and tool permissions.
- **Usage controls.** Set concurrency limits, daily and monthly USD budgets, and four token rates per model. Members can only view their own usage.
- **Branding.** Customize the shared logo, name, labels and home page tagline. The sign-in page uses the same branding.

Members can sign in over your internal network or through a public endpoint you configure.

## Getting started

### 1. Install the plugin

Start with a working DSH server. Account, permission and file management use the existing DSH runtime. Members do not need sudo access. Python and systemd are optional.

The workspace browser requires Linux, Chrome or Chromium, bubblewrap, and an enabled `dsh-browser` plugin. If these requirements are missing, DSH hides the browser entry and keeps account features available.

**Install from a file.** Download the [v0.1.0 package](https://github.com/dthu528/dsh-users-manage/releases/download/v0.1.0/dsh-users-manage-0.1.0.tgz) and install and enable it in the server’s DSH plugin manager. Then [configure member access (Chinese)](docs/operations.md#已有-dsh-服务接入). The package includes the tool permission, multi-user service and execution tool components.

<details>
<summary>Install from the DSH plugin index</summary>

1. On the server, open the DSH plugins page and enable the custom plugin index under experimental features.
2. In the discovery view, add the following index source.

```text
https://github.com/dthu528/dsh-users-manage/releases/latest/download/index.json
```

3. Search for **dsh-users-manage**, then install and enable it.
4. [Configure member access (Chinese)](docs/operations.md#已有-dsh-服务接入) on your existing DSH server.

</details>

### 2. Set up the service

1. Configure the models you want to offer in the authorized DSH console on the server.
2. Open **Multi-user service** in the sidebar and create the first administrator account.
3. Confirm where to store member data. The setup wizard can also create the recommended shared directories with read-only access by default.
4. Enter the sign-in hostname or IP address, check the port and model status, then finish setup. Administrators and members use the same sign-in page. The server determines each account’s role.

For example, members might use `http://team-server.local:18620/lan/`. Your network must resolve the hostname, for example through mDNS. The plugin keeps a fallback IP address. Existing installations retain their settings and do not need to repeat setup.

### 3. Add members

1. Open **Multi-user service → Members** and choose **New account** or **Invite member**.
2. Enter the account details and assign permissions. You can copy another member’s permissions as a starting point.
3. For an account you created, share the member sign-in URL shown under **My account**. For an invitation, send the complete invitation link so the recipient can finish registration.
4. Use **Invitation history** below the member list to check, revoke or reissue invitations. Each link works once and expires after 24 hours.

Members can change their own passwords under **My account**. Administrators can edit names, roles and status under **Account status**. When transferring administrator duties, promote the successor first. If someone else saves changes while you are editing, the service keeps your draft and asks you to reload before saving.

| URL | Purpose |
| --- | --- |
| `http(s)://server/` | Redirects to the shared sign-in page |
| `http(s)://server/lan/` | Sign in, accept invitations and access features assigned to your role |
| `http(s)://server/lan/admin/` | Redirects older administrator links to the same page |

Use the protocol, hostname and port configured for your deployment.

### 4. Configure model prices and spending limits

1. Under **Usage statistics**, enter the input, output, cache-read and cache-write rates for each model in USD per million tokens. Select **Save prices**.
2. Edit a member’s account to set concurrent task limits and daily or monthly USD budgets. Leave a budget blank for unlimited spending or enter `0` to pause new tasks.
3. Members can review their own limits and costs under **My account**. Daily and monthly totals follow Beijing time (UTC+8).

For accounts with a spending limit, missing prices or unknown usage pause new requests. Running requests settle when they finish, so final costs can exceed the limit.

## Execution boundaries

Members can read and write files only in their own directories and authorized shared directories, subject to the permissions on each directory. These rules cover the file manager, Bash, Node.js, terminals and subagents. They also apply to the full-access preset. Scripts must respect read-only shares.

DSH’s bundled Landlock launcher enforces these restrictions. System libraries and DSH program files are read-only. Temporary files and configuration directories live inside each member’s home directory. Member processes do not receive host credentials. If the native isolation check fails, DSH blocks member execution.

Members cannot use shared host MCP servers or third-party tool plugins whose isolation cannot be verified, even if granted access. Local host tools retain their existing capabilities. Network access follows the DSH and server configuration. Directory restrictions provide neither network nor virtual machine isolation.

This fork targets Linux servers running DSH `0.3.0-rc.2`. Members connect through a browser. See the [release test results](https://github.com/dthu528/dsh-users-manage/releases/tag/v0.1.0) for details on other versions and platforms.

## Upgrades and maintenance

Back up your DSH profile and member data before updating. Keep the same data directories and refresh any open administration pages after the update. Use `dsh-lan` to manage the service and `/lan/` to sign in.

See the [operations guide (Chinese)](docs/operations.md) for optional service scripts, backups and recovery.

[MIT License](LICENSE)
