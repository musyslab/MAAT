# MAAT (formerly known as TA-Bot)

# How to install MAAT (if on Windows)

## Install WSL Ubuntu

Download Ubuntu App from Windows Store

## Install packages:

In Ubuntu:

Update Packages:

```sudo apt update```

Install and verify npm is working:

```npm -v```

Install Docker (Follow instructions at: https://docs.docker.com/engine/install/ubuntu/)

## Install MAAT:

```git clone https://github.com/musyslab/MAAT.git```

Create `tabot.env` in the MAAT folder. Look at `tabot.env.example` as a reference.

## Run MAAT

From the MAAT folder, run:

```docker compose --env-file tabot.env up```

It will take a while to compile the first time, but once it is ready navigate to the URL:

```http://localhost:3000/```

The browser sends API requests to `/api` on the frontend's origin. In Compose, Vite forwards them to `http://backend:5000` on the shared network. If you run Flask directly on your development machine on port 5000, run `npm install` and `npm run dev` from `frontend`. Vite then uses `http://localhost:5000` by default.

## View the local MAAT Database

Download DBDeaver: https://dbeaver.io/download/

In DBBeaver, connect to: ```localhost:3306```

## Pushing Docker Image to Production:

Get a github personal access token (PAT)

```export CR_PAT=<github personal access token>```

```echo $CR_PAT | docker login ghcr.io -u USERNAME --password-stdin```

```cd into the frontend/backend directory```

```docker build -f Dockerfile.prod -t ghcr.io/musyslab/tabot-<frontend/backend>:v<VERSION_NUMBER> .```

```docker push ghcr.io/musyslab/tabot-<frontend/backend>:v<VERSION_NUMBER>```
