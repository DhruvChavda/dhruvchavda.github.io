// Local icon components (no CDN equivalent or CDN broken)
import Aws from "../icons/Aws.astro";
import SlackIcon from "../icons/Slack.astro";
import GitLeaksIcon from "../icons/GitLeaks.astro";
import InfisicalIcon from "../icons/Infisical.astro";
import EntraIDIcon from "../icons/EntraID.astro";

// Simple Icons CDN base URL (serves SVGs in any color)
const si = (slug) => `https://cdn.simpleicons.org/${slug}/white`;

// Helpers to create consistent tag shapes (both fields always present)
const cdn = (name, slug) => ({ name, iconUrl: si(slug), icon: null });
const local = (name, icon) => ({ name, iconUrl: null, icon });

export const TAGS = {
  // DevOps & Infrastructure
  TERRAFORM: cdn("Terraform", "terraform"),
  AWS: local("Amazon Web Services", Aws),
  CLOUDFORMATION: local("AWS CloudFormation", Aws),
  KUBERNETES: cdn("Kubernetes", "kubernetes"),
  ISTIO: cdn("Istio (Service Mesh)", "istio"),
  HELM: cdn("Helm", "helm"),
  DOCKER: cdn("Docker", "docker"),
  DIGITALOCEAN: cdn("DigitalOcean", "digitalocean"),
  CLOUDFLARE: cdn("Cloudflare", "cloudflare"),
  // No Simple Icons logo for these: use the Kubernetes and CNCF marks
  KARPENTER: cdn("Karpenter", "kubernetes"),
  KEDA: cdn("KEDA", "cncf"),

  // CI/CD & Monitoring
  GITLAB: cdn("GitLab Pipelines", "gitlab"),
  JENKINS: cdn("Jenkins", "jenkins"),
  ARGOCD: cdn("Argo CD", "argo"),
  ARGO_ROLLOUTS: cdn("Argo Rollouts", "argo"),
  GITLEAKS: local("GitLeaks", GitLeaksIcon),
  PROMETHEUS: cdn("Prometheus", "prometheus"),
  ALERTMANAGER: cdn("Alertmanager", "prometheus"),
  GRAFANA: cdn("Grafana", "grafana"),
  DATADOG: cdn("Datadog", "datadog"),
  SUMOLOGIC: cdn("Sumologic", "sumologic"),
  PAGERDUTY: cdn("PagerDuty", "pagerduty"),
  LOKI: cdn("Loki (Log Aggregation)", "grafana"),
  TEMPO: cdn("Tempo (Tracing)", "grafana"),
  OPENTELEMETRY: cdn("OpenTelemetry", "opentelemetry"),

  // Security, Governance & Platform
  CLOUDFLARE_ZT: cdn("Cloudflare Zero Trust", "cloudflare"),
  IAM_IDENTITY_CENTER: local("AWS IAM Identity Center", Aws),
  OPENCOST: cdn("OpenCost", "cncf"),
  BACKSTAGE: cdn("Backstage", "backstage"),
  MCP: cdn("MCP Servers", "modelcontextprotocol"),

  // Programming Languages
  PYTHON: cdn("Python", "python"),
  GO: cdn("Go", "go"),
  BASH: cdn("Bash - Zsh", "gnubash"),
  CPP: cdn("C++", "cplusplus"),

  // Communication & Collaboration
  SLACK: local("Slack Workflows", SlackIcon),
  JIRA: cdn("Jira", "jira"),
  WORDPRESS: cdn("WordPress", "wordpress"),
  AIRFLOW: cdn("Apache Airflow", "apacheairflow"),
  INFISICAL: local("Infisical", InfisicalIcon),
  ENTRA: local("Microsoft Entra ID", EntraIDIcon),

  // Version Control
  GIT: cdn("Git", "git"),
  GITHUB: cdn("Github", "github"),

  // System Administration
  LINUX: cdn("Linux", "linux"),
};
