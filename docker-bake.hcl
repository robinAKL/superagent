# Used by the deploy workflow: builds the app and browser images in parallel with one shared BuildKit cache.
# The npm ci / build stage is identical in both Dockerfiles, so it is built once and reused by both targets.
# Cache entries use the GitHub Actions cache backend and only work inside GitHub Actions.
variable "IMAGE" {
  default = "superagent:local"
}

variable "BROWSER_IMAGE" {
  default = "superagent-browser:local"
}

group "default" {
  targets = ["app", "browser"]
}

target "app" {
  context    = "."
  dockerfile = "Dockerfile"
  tags       = [IMAGE]
  cache-from = ["type=gha,scope=superagent-app"]
  cache-to   = ["type=gha,mode=max,scope=superagent-app"]
}

target "browser" {
  context    = "."
  dockerfile = "Dockerfile.browser"
  tags       = [BROWSER_IMAGE]
  cache-from = ["type=gha,scope=superagent-browser", "type=gha,scope=superagent-app"]
  cache-to   = ["type=gha,mode=max,scope=superagent-browser"]
}
