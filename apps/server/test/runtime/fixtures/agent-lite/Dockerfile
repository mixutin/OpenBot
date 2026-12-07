# Tiny stand-in for the agent runtime image, for test/runtime/docker.integration.test.ts:
#   docker build -t openbot-test/agent-lite:latest apps/server/test/runtime/fixtures/agent-lite
FROM debian:bookworm-slim
RUN useradd --create-home --home-dir /home/agent --uid 1000 --user-group --shell /bin/bash agent && mkdir -p /home/agent/work && chown -R agent:agent /home/agent
COPY --chmod=755 claude /usr/local/bin/claude
USER agent
WORKDIR /home/agent/work
ENTRYPOINT ["sleep", "infinity"]
