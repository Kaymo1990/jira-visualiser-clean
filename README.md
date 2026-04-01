# Jira Visualiser

A Node.js web app for exploring Jira delivery work in two ways:

- **Jira Visualiser**: graph view of an epic and its linked issues
- **Incident Map**: graph view focused on incident relationships, ownership, and status

The app helps teams quickly understand issue relationships, ownership, and blockers without manually clicking through Jira.

## What This Project Does

This project provides an interactive frontend with a lightweight Express backend that:

- Authenticates against Jira Cloud using API token credentials
- Fetches Jira issues, links, and related metadata
- Builds graph data structures for visual exploration
- Caches responses in memory to improve performance and reduce repeated Jira calls

---

## Main Modes

## 1) Jira Visualiser

Use this mode when you want to understand delivery around a specific epic.

### Key capabilities

- Start from a chosen epic key
- Visualise linked issues as nodes and relationships as edges
- Highlight issue types and states
- See owner/team context and supporting issue details

### Typical use case

- You are planning a release and want to understand how epic work branches across teams and issue types.

---

## 2) Incident Map

Use this mode when you want to investigate incidents and their surrounding dependency graph.

### Key capabilities

- Start from an incident key and expand out by depth
- Filter by team and status to reduce noise
- Focus on incident-related issue types (including platform incident flows)
- Trace connected work to identify ownership and likely coordination points

### Typical use case

- You are triaging an incident and need a fast view of linked issues, impacted streams, and responsible teams.

---

## Tech Stack

- **Backend**: Node.js, Express, Axios, CORS, dotenv
- **Frontend**: HTML, CSS, vanilla JavaScript
- **Data Source**: Jira Cloud REST API

---

## Local Setup

## 1) Install dependencies

```bash
npm install
```

## 2) Configure environment variables

Create a `.env` file in the project root with:

```env
JIRA_BASE_URL=https://your-domain.atlassian.net/
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=your_api_token
```

You can copy from `.env.example` and fill in your values.

## 3) Run the app

```bash
npm start
```

The app runs on:

- `http://localhost:3000` (default)
- or the port in `PORT` if set by the environment

---

## Azure Deployment Notes

If deploying to Azure App Service (Linux):

- Ensure app settings include `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`
- Use Node 20 runtime
- If dependencies are not present after zip deploy, set a startup command that installs them when needed

Example startup command:

```sh
/bin/sh -c 'if [ ! -d node_modules ]; then npm install --omit=dev; fi; node server.js'
```

---

## Security Notes

- Never commit `.env` to source control
- Rotate Jira API tokens if they are ever exposed in logs or terminal output
- Use least-privilege Jira accounts/tokens for production usage

---

## Troubleshooting

## App starts locally but fails in Azure

- Check App Service application logs
- Confirm required environment variables exist
- Confirm startup command points to `node server.js`
- Confirm dependencies are available (`dotenv`, `express`, etc.)

## Jira calls fail (401/403)

- Verify Jira email/token pair
- Verify base URL format and tenant domain
- Confirm the Jira account has permission to view the relevant issues

---

## Project Structure

```text
server.js                # Express server and Jira integration
public/index.html        # Main UI
public/app.js            # Client-side interaction and graph logic
public/style.css         # Styling
public/default-avatar.svg
package.json
```

---

## Future Improvements

- Add a dedicated `/health` endpoint for deployment checks
- Add automated deployment workflow
- Add optional persistent cache layer
- Add screenshots and guided examples for each mode
