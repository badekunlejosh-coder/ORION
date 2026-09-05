# ORION — Personal AI Assistant

ORION is a private, server-backed personal AI assistant with chat, in-app web research, local tasks, memory, voice input, and PDF/TXT/MD/JSON/CSV analysis.

## Local run

1. Install Node.js 20+.
2. Copy `.env.example` to `.env`.
3. Add your OpenAI API key and choose a strong `ORION_ACCESS_CODE`.
4. Run `npm ci`.
5. Run `npm start`.
6. Open `http://localhost:3000`.

## Publish ORION on Render

Render supports Node/Express web services and gives each service a public `onrender.com` URL. See the official deployment guide: https://render.com/docs/deploy-node-express-app

### Fast path

1. Put this folder in a GitHub repository.
2. In Render, choose **New → Web Service** and connect the repository.
3. Build command: `npm ci`
4. Start command: `npm start`
5. Add environment variables:
   - `OPENAI_API_KEY` = your OpenAI API key
   - `ORION_ACCESS_CODE` = a long random private access code
   - `OPENAI_MODEL` = `gpt-5.6-luna`
   - `NODE_ENV` = `production`
6. Deploy and open the generated public URL.
7. Verify `/api/health` and sign in to ORION.

The included `render.yaml` can be used as deployment configuration.

## Railway alternative

Railway can deploy Node.js apps from GitHub or the CLI. The official quick start is https://docs.railway.com/quick-start. After deployment, generate a public domain in the service settings.

## Important production note: memory/tasks

The current version stores tasks and memory as JSON files. Many cloud services use ephemeral filesystems, so these records can be lost during redeploys or instance replacement unless a persistent volume is configured. For a durable multi-user production release, the next upgrade should move memory/tasks to a database and add user accounts.

## Security

- The OpenAI API key stays server-side.
- Set `ORION_ACCESS_CODE` before making the app public.
- HTTPS should be used for public deployment.
- Do not commit `.env` or API keys to GitHub.
