import { describe, expect, it } from "vite-plus/test";
import {
    dnsMetricQueries,
    httpQueries,
    kubernetesLabels,
    metricQueries,
    mysqlMetricQueries,
    postgresMetricQueries,
    visitorsQuery,
    volumeMetricQueries,
} from "../../packages/api/src/observability";

const cluster = "cluster-1";

// The exact PromQL each builder sends, so a refactor can't change what Uncloud clusters query.
describe("Uncloud PromQL", () => {
    it("charts machines and services", () => {
        expect(metricQueries(cluster, 60, 30)).toMatchInlineSnapshot(`
          {
            "cores": "count by (machine_id) (node_cpu_seconds_total{customer_id="cluster-1",mode="idle"})",
            "cpu": "100 * sum by (machine_id) (rate(node_cpu_seconds_total{customer_id="cluster-1",mode!~"idle|guest|guest_nice"}[120s]))",
            "cpuMode": "100 * sum by (machine_id, mode) (rate(node_cpu_seconds_total{customer_id="cluster-1",mode!~"idle|guest|guest_nice"}[120s]))",
            "cpuPressure": "100 * sum by (machine_id) (rate(node_pressure_cpu_waiting_seconds_total{customer_id="cluster-1"}[120s]))",
            "disk": "sum by (machine_id) (max by (machine_id, device, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"})) - sum by (machine_id) (max by (machine_id, device, fstype) (node_filesystem_avail_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"}))",
            "diskRead": "sum by (machine_id) (rate(node_disk_read_bytes_total{customer_id="cluster-1",device!~"loop.*|ram.*|dm-.*"}[120s]))",
            "diskTotal": "sum by (machine_id) (max by (machine_id, device, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"}))",
            "diskWrite": "sum by (machine_id) (rate(node_disk_written_bytes_total{customer_id="cluster-1",device!~"loop.*|ram.*|dm-.*"}[120s]))",
            "filesystemTotal": "max by (machine_id, device, mountpoint, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"})",
            "filesystemUsed": "max by (machine_id, device, mountpoint, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"}) - max by (machine_id, device, mountpoint, fstype) (node_filesystem_avail_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"})",
            "ioPressure": "100 * sum by (machine_id) (rate(node_pressure_io_waiting_seconds_total{customer_id="cluster-1"}[120s]))",
            "load": "max by (machine_id) (node_load1{customer_id="cluster-1"})",
            "memory": "max by (machine_id) (node_memory_MemTotal_bytes{customer_id="cluster-1"}) - max by (machine_id) (node_memory_MemAvailable_bytes{customer_id="cluster-1"})",
            "memoryPressure": "100 * sum by (machine_id) (rate(node_pressure_memory_waiting_seconds_total{customer_id="cluster-1"}[120s]))",
            "memoryTotal": "max by (machine_id) (node_memory_MemTotal_bytes{customer_id="cluster-1"})",
            "networkIn": "sum by (machine_id) (rate(node_network_receive_bytes_total{customer_id="cluster-1",device!~"lo|veth.*|docker.*|br-.*|virbr.*|uncloud|uc.*|wg.*"}[120s]))",
            "networkOut": "sum by (machine_id) (rate(node_network_transmit_bytes_total{customer_id="cluster-1",device!~"lo|veth.*|docker.*|br-.*|virbr.*|uncloud|uc.*|wg.*"}[120s]))",
            "serviceCpu": "100 * sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (rate(container_cpu_usage_seconds_total{customer_id="cluster-1",container_label_uncloud_service_id!=""}[120s])))",
            "serviceMemory": "sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (container_memory_working_set_bytes{customer_id="cluster-1",container_label_uncloud_service_id!=""}))",
            "serviceNetworkIn": "sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (rate(container_network_receive_bytes_total{customer_id="cluster-1",container_label_uncloud_service_id!=""}[120s])))",
            "serviceNetworkOut": "sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (rate(container_network_transmit_bytes_total{customer_id="cluster-1",container_label_uncloud_service_id!=""}[120s])))",
          }
        `);
        expect(metricQueries(cluster, 15, 15, ["a1", "b2"])).toMatchInlineSnapshot(`
          {
            "cores": "count by (machine_id) (node_cpu_seconds_total{customer_id="cluster-1",mode="idle"})",
            "cpu": "100 * sum by (machine_id) (rate(node_cpu_seconds_total{customer_id="cluster-1",mode!~"idle|guest|guest_nice"}[60s]))",
            "cpuMode": "100 * sum by (machine_id, mode) (rate(node_cpu_seconds_total{customer_id="cluster-1",mode!~"idle|guest|guest_nice"}[60s]))",
            "cpuPressure": "100 * sum by (machine_id) (rate(node_pressure_cpu_waiting_seconds_total{customer_id="cluster-1"}[60s]))",
            "disk": "sum by (machine_id) (max by (machine_id, device, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"})) - sum by (machine_id) (max by (machine_id, device, fstype) (node_filesystem_avail_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"}))",
            "diskRead": "sum by (machine_id) (rate(node_disk_read_bytes_total{customer_id="cluster-1",device!~"loop.*|ram.*|dm-.*"}[60s]))",
            "diskTotal": "sum by (machine_id) (max by (machine_id, device, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"}))",
            "diskWrite": "sum by (machine_id) (rate(node_disk_written_bytes_total{customer_id="cluster-1",device!~"loop.*|ram.*|dm-.*"}[60s]))",
            "filesystemTotal": "max by (machine_id, device, mountpoint, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"})",
            "filesystemUsed": "max by (machine_id, device, mountpoint, fstype) (node_filesystem_size_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"}) - max by (machine_id, device, mountpoint, fstype) (node_filesystem_avail_bytes{customer_id="cluster-1",fstype!~"^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$",mountpoint!~"^/boot($|/.*)"})",
            "ioPressure": "100 * sum by (machine_id) (rate(node_pressure_io_waiting_seconds_total{customer_id="cluster-1"}[60s]))",
            "load": "max by (machine_id) (node_load1{customer_id="cluster-1"})",
            "memory": "max by (machine_id) (node_memory_MemTotal_bytes{customer_id="cluster-1"}) - max by (machine_id) (node_memory_MemAvailable_bytes{customer_id="cluster-1"})",
            "memoryPressure": "100 * sum by (machine_id) (rate(node_pressure_memory_waiting_seconds_total{customer_id="cluster-1"}[60s]))",
            "memoryTotal": "max by (machine_id) (node_memory_MemTotal_bytes{customer_id="cluster-1"})",
            "networkIn": "sum by (machine_id) (rate(node_network_receive_bytes_total{customer_id="cluster-1",device!~"lo|veth.*|docker.*|br-.*|virbr.*|uncloud|uc.*|wg.*"}[60s]))",
            "networkOut": "sum by (machine_id) (rate(node_network_transmit_bytes_total{customer_id="cluster-1",device!~"lo|veth.*|docker.*|br-.*|virbr.*|uncloud|uc.*|wg.*"}[60s]))",
            "serviceCpu": "100 * sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (rate(container_cpu_usage_seconds_total{customer_id="cluster-1",container_label_uncloud_service_id=~"a1|b2"}[60s])))",
            "serviceMemory": "sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (container_memory_working_set_bytes{customer_id="cluster-1",container_label_uncloud_service_id=~"a1|b2"}))",
            "serviceNetworkIn": "sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (rate(container_network_receive_bytes_total{customer_id="cluster-1",container_label_uncloud_service_id=~"a1|b2"}[60s])))",
            "serviceNetworkOut": "sum by (machine_id, container_label_uncloud_service_id, name) (max by (machine_id, container_label_uncloud_service_id, name, interface) (rate(container_network_transmit_bytes_total{customer_id="cluster-1",container_label_uncloud_service_id=~"a1|b2"}[60s])))",
          }
        `);
    });

    it("charts volumes, databases, DNS and HTTP", () => {
        expect(volumeMetricQueries(cluster, 60, 30, "app", "data", ["web", "worker"]))
            .toMatchInlineSnapshot(`
          {
            "volumeRead": "label_replace(sum by (machine_id, container_label_uncloud_service_name, name) (rate(container_fs_reads_bytes_total{customer_id="cluster-1",container_label_uncloud_service_name=~"app-web|app-worker"}[120s])), "container_label_uncloud_service_id", "$1", "container_label_uncloud_service_name", "(.*)")",
            "volumeSize": "label_replace(max by (machine_id, volume) (clowder_volume_size_bytes{customer_id="cluster-1",volume="app-data"}), "container_label_uncloud_service_id", "$1", "volume", "(.*)")",
            "volumeWrite": "label_replace(sum by (machine_id, container_label_uncloud_service_name, name) (rate(container_fs_writes_bytes_total{customer_id="cluster-1",container_label_uncloud_service_name=~"app-web|app-worker"}[120s])), "container_label_uncloud_service_id", "$1", "container_label_uncloud_service_name", "(.*)")",
          }
        `);
        expect(volumeMetricQueries(cluster, 60, 30, undefined, "data", ["web"], "pinned"))
            .toMatchInlineSnapshot(`
          {
            "volumeRead": "label_replace(sum by (machine_id, container_label_uncloud_service_name, name) (rate(container_fs_reads_bytes_total{customer_id="cluster-1",container_label_uncloud_service_name=~"web"}[120s])), "container_label_uncloud_service_id", "$1", "container_label_uncloud_service_name", "(.*)")",
            "volumeSize": "label_replace(max by (machine_id, volume) (clowder_volume_size_bytes{customer_id="cluster-1",volume="pinned"}), "container_label_uncloud_service_id", "$1", "volume", "(.*)")",
            "volumeWrite": "label_replace(sum by (machine_id, container_label_uncloud_service_name, name) (rate(container_fs_writes_bytes_total{customer_id="cluster-1",container_label_uncloud_service_name=~"web"}[120s])), "container_label_uncloud_service_id", "$1", "container_label_uncloud_service_name", "(.*)")",
          }
        `);
        expect(postgresMetricQueries(cluster, 60, 30, ["a1"])).toMatchInlineSnapshot(`
          {
            "postgresCacheHit": "100 * sum by (machine_id) (rate(pg_stat_database_blks_hit{customer_id="cluster-1",container_label_uncloud_service_id=~"a1",datname!~"template.*"}[120s])) / (sum by (machine_id) (rate(pg_stat_database_blks_hit{customer_id="cluster-1",container_label_uncloud_service_id=~"a1",datname!~"template.*"}[120s])) + sum by (machine_id) (rate(pg_stat_database_blks_read{customer_id="cluster-1",container_label_uncloud_service_id=~"a1",datname!~"template.*"}[120s])))",
            "postgresConnections": "sum by (machine_id) (pg_stat_database_numbackends{customer_id="cluster-1",container_label_uncloud_service_id=~"a1",datname!~"template.*"})",
            "postgresMaxConnections": "max by (machine_id) (pg_settings_max_connections{customer_id="cluster-1",container_label_uncloud_service_id=~"a1"})",
            "postgresSize": "sum by (machine_id) (pg_database_size_bytes{customer_id="cluster-1",container_label_uncloud_service_id=~"a1",datname!~"template.*"})",
            "postgresTransactions": "sum by (machine_id) (rate(pg_stat_database_xact_commit{customer_id="cluster-1",container_label_uncloud_service_id=~"a1",datname!~"template.*"}[120s])) + sum by (machine_id) (rate(pg_stat_database_xact_rollback{customer_id="cluster-1",container_label_uncloud_service_id=~"a1",datname!~"template.*"}[120s]))",
          }
        `);
        expect(mysqlMetricQueries(cluster, 60, 30, ["a1"])).toMatchInlineSnapshot(`
          {
            "mysqlCacheHit": "100 * (1 - sum by (machine_id) (rate(mysql_global_status_innodb_buffer_pool_reads{customer_id="cluster-1",container_label_uncloud_service_id=~"a1"}[120s])) / sum by (machine_id) (rate(mysql_global_status_innodb_buffer_pool_read_requests{customer_id="cluster-1",container_label_uncloud_service_id=~"a1"}[120s])))",
            "mysqlConnections": "sum by (machine_id) (mysql_global_status_threads_connected{customer_id="cluster-1",container_label_uncloud_service_id=~"a1"})",
            "mysqlMaxConnections": "max by (machine_id) (mysql_global_variables_max_connections{customer_id="cluster-1",container_label_uncloud_service_id=~"a1"})",
            "mysqlQueries": "sum by (machine_id) (rate(mysql_global_status_queries{customer_id="cluster-1",container_label_uncloud_service_id=~"a1"}[120s]))",
            "mysqlSize": "sum by (machine_id) (mysql_info_schema_schema_size_bytes{customer_id="cluster-1",container_label_uncloud_service_id=~"a1"})",
          }
        `);
        expect(dnsMetricQueries(cluster, 60, 30)).toMatchInlineSnapshot(`
          {
            "dnsAvailability": "min by (machine_id) (min_over_time(up{customer_id="cluster-1",job="prometheus.scrape.uncloud"}[60s]))",
            "dnsErrors": "(sum by (machine_id) (rate(uncloud_dns_query_total{customer_id="cluster-1",job="prometheus.scrape.uncloud",status="err"}[120s]))) or (0 * sum by (machine_id) (rate(uncloud_dns_query_total{customer_id="cluster-1",job="prometheus.scrape.uncloud"}[120s])))",
            "dnsQueries": "sum by (machine_id) (rate(uncloud_dns_query_total{customer_id="cluster-1",job="prometheus.scrape.uncloud"}[120s]))",
          }
        `);

        const hosts = new Map([["a1", ["app.example.com"]]]);

        expect(httpQueries(cluster, 60, 30, hosts)).toMatchInlineSnapshot(`
          {
            "httpErrors": {
              "perHost": true,
              "query": "sum by (host) (rate(caddy_http_request_duration_seconds_count{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute",code=~"5.."}[120s])) or sum by (host) (rate(caddy_http_request_duration_seconds_count{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s])) * 0",
            },
            "httpHostBuckets": {
              "batched": true,
              "perHost": false,
              "query": "sum by (host, le) (rate(caddy_http_request_duration_seconds_bucket{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s]))",
            },
            "httpHostBytes": {
              "perHost": false,
              "query": "sum by (host) (rate(caddy_http_response_size_bytes_sum{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s]))",
            },
            "httpHostStatus": {
              "perHost": false,
              "query": "sum by (host, status_class) (label_replace(rate(caddy_http_request_duration_seconds_count{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s]), "status_class", "\${1}xx", "code", "([1-5]).."))",
            },
            "httpLatency": {
              "batched": true,
              "perHost": true,
              "quantile": 0.95,
              "query": "sum by (host, le) (rate(caddy_http_request_duration_seconds_bucket{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s]))",
            },
            "httpLatencyP50": {
              "batched": true,
              "perHost": true,
              "quantile": 0.5,
              "query": "sum by (host, le) (rate(caddy_http_request_duration_seconds_bucket{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s]))",
            },
            "httpLatencyP99": {
              "batched": true,
              "perHost": true,
              "quantile": 0.99,
              "query": "sum by (host, le) (rate(caddy_http_request_duration_seconds_bucket{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s]))",
            },
            "httpRequests": {
              "perHost": true,
              "query": "sum by (host) (rate(caddy_http_request_duration_seconds_count{customer_id="cluster-1",host=~"app\\\\.example\\\\.com",handler="subroute"}[120s]))",
            },
          }
        `);
        expect(visitorsQuery(cluster, 3600, hosts)).toMatchInlineSnapshot(
            `"sum by (country, client, proto) (increase(loki_process_custom_http_visitor_requests_total{customer_id="cluster-1",host=~"app\\\\.example\\\\.com"}[3600s]))"`,
        );
    });
});

// Kubernetes series carry the pod, and the resource only through kube-state-metrics' pod labels.
describe("Kubernetes PromQL", () => {
    it("joins each pod's series to its resource, within Clowder's namespaces", () => {
        const { networkIn, serviceCpu, serviceMemory, serviceNetworkIn, serviceNetworkOut } =
            metricQueries(cluster, 30, 30, ["r1"], kubernetesLabels(["clowder-p1"]));

        expect({
            networkIn,
            serviceCpu,
            serviceMemory,
            serviceNetworkIn,
            serviceNetworkOut,
        }).toMatchInlineSnapshot(`
          {
            "networkIn": "sum by (machine_id) (rate(node_network_receive_bytes_total{customer_id="cluster-1",device!~"lo|veth.*|docker.*|br-.*|virbr.*|uncloud|uc.*|wg.*|cni.*|flannel.*|cali.*|cilium.*|lxc.*|tunl.*|vxlan.*|weave.*|kube-.*|nodelocaldns"}[120s]))",
            "serviceCpu": "100 * sum by (machine_id, label_clowder_run_resource, pod) (max by (machine_id, label_clowder_run_resource, pod, interface) (rate(container_cpu_usage_seconds_total{customer_id="cluster-1",namespace=~"clowder-p1"}[120s]) * on (namespace, pod) group_left (label_clowder_run_resource) max by (namespace, pod, label_clowder_run_resource) (kube_pod_labels{customer_id="cluster-1",namespace=~"clowder-p1",label_clowder_run_resource=~"r1"})))",
            "serviceMemory": "sum by (machine_id, label_clowder_run_resource, pod) (max by (machine_id, label_clowder_run_resource, pod, interface) (container_memory_working_set_bytes{customer_id="cluster-1",namespace=~"clowder-p1"} * on (namespace, pod) group_left (label_clowder_run_resource) max by (namespace, pod, label_clowder_run_resource) (kube_pod_labels{customer_id="cluster-1",namespace=~"clowder-p1",label_clowder_run_resource=~"r1"})))",
            "serviceNetworkIn": "sum by (machine_id, label_clowder_run_resource, pod) (max by (machine_id, label_clowder_run_resource, pod, interface) (rate(container_network_receive_bytes_total{customer_id="cluster-1",namespace=~"clowder-p1"}[120s]) * on (namespace, pod) group_left (label_clowder_run_resource) max by (namespace, pod, label_clowder_run_resource) (kube_pod_labels{customer_id="cluster-1",namespace=~"clowder-p1",label_clowder_run_resource=~"r1"})))",
            "serviceNetworkOut": "sum by (machine_id, label_clowder_run_resource, pod) (max by (machine_id, label_clowder_run_resource, pod, interface) (rate(container_network_transmit_bytes_total{customer_id="cluster-1",namespace=~"clowder-p1"}[120s]) * on (namespace, pod) group_left (label_clowder_run_resource) max by (namespace, pod, label_clowder_run_resource) (kube_pod_labels{customer_id="cluster-1",namespace=~"clowder-p1",label_clowder_run_resource=~"r1"})))",
          }
        `);
    });
});
