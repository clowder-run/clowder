export type AuditTargetType =
    | "api_key"
    | "bucket"
    | "builder"
    | "cluster"
    | "deployment"
    | "environment"
    | "git_connection"
    | "git_oauth_provider"
    | "group"
    | "instance"
    | "invitation"
    | "member"
    | "notification_channel"
    | "oidc_provider"
    | "organization"
    | "project"
    | "resource"
    | "s3_connection"
    | "sandbox_image"
    | "user";

/** Every action the audit log records, with its label. Client-safe. Stored, so never rename a key. */
export const auditActions = {
    "api_key.create": "Created API key",
    "api_key.update": "Updated API key",
    "api_key.delete": "Deleted API key",
    "bucket.create": "Created bucket",
    "bucket.reveal_credentials": "Revealed bucket credentials",
    "bucket.set_quota": "Changed bucket quota",
    "bucket.retry": "Retried bucket setup",
    "bucket.delete": "Deleted bucket",
    "builder.create": "Created builder",
    "builder.update": "Updated builder",
    "builder.set_default": "Set default builder",
    "builder.delete": "Deleted builder",
    "cluster.create": "Connected cluster",
    "cluster.update_sidecar": "Updated sidecar connection",
    "cluster.provision": "Started cluster setup",
    "cluster.start_provisioning": "Ran cluster setup",
    "cluster.initialize": "Initialized cluster",
    "cluster.retry_initialization": "Retried cluster initialization",
    "cluster.update_retention": "Changed metrics retention",
    "cluster.update_scrape_interval": "Changed scrape interval",
    "cluster.set_domain": "Set cluster domain",
    "cluster.clear_domain": "Removed cluster domain",
    "cluster.set_default_gateway": "Set default Gateway",
    "cluster.set_namespaces": "Changed allowed namespaces",
    "cluster.reveal_monitoring": "Revealed monitoring connection",
    "cluster.delete": "Deleted cluster",
    "deployment.cancel": "Cancelled deployment",
    "deployment.delete": "Deleted deployment",
    "environment.create": "Created environment",
    "environment.rename": "Renamed environment",
    "environment.sync": "Synced environment",
    "environment.set_previews": "Changed pull request previews",
    "environment.delete": "Deleted environment",
    "git_connection.create": "Created Git connection",
    "git_connection.update": "Updated Git connection",
    "git_connection.delete": "Deleted Git connection",
    "git_connection.push_file": "Pushed file to Git",
    "git_oauth_provider.create": "Created Git OAuth application",
    "group.create": "Created group",
    "group.update": "Updated group",
    "group.move": "Moved group",
    "group.copy": "Copied group",
    "group.delete": "Deleted group",
    "instance.update_settings": "Changed instance settings",
    "invitation.create": "Invited member",
    "invitation.accept": "Accepted invitation",
    "invitation.reject": "Declined invitation",
    "invitation.cancel": "Cancelled invitation",
    "machine.prepare": "Prepared machine",
    "machine.add": "Added machine",
    "machine.discard": "Discarded pending machine",
    "machine.remove": "Removed machine",
    "member.join": "Joined with single sign-on",
    "member.update_role": "Changed member role",
    "member.remove": "Removed member",
    "member.leave": "Left organization",
    "notification_channel.create": "Created notification channel",
    "notification_channel.set_enabled": "Toggled notification channel",
    "notification_channel.delete": "Deleted notification channel",
    "oidc_provider.save": "Saved sign-in provider",
    "oidc_provider.delete": "Deleted sign-in provider",
    "organization.create": "Created organization",
    "organization.update": "Updated organization",
    "organization.delete": "Deleted organization",
    "project.create": "Created project",
    "project.update": "Updated project",
    "project.delete": "Deleted project",
    "resource.create": "Created resource",
    "resource.import": "Imported workloads",
    "resource.update": "Updated resource",
    "resource.update_spec": "Edited resource spec",
    "resource.update_variables": "Updated variables",
    "resource.update_settings": "Updated resource settings",
    "resource.set_builder": "Changed resource builder",
    "resource.deploy": "Deployed resource",
    "resource.set_running": "Started or stopped resource",
    "resource.set_pending_delete": "Staged resource deletion",
    "resource.delete": "Deleted resource",
    "resource.discard_changes": "Discarded changes",
    "resource.move": "Moved resource",
    "resource.copy": "Copied resource",
    "resource.move_service": "Moved service",
    "resource.set_group": "Changed resource group",
    "resource.set_git_source": "Set Git source",
    "resource.pull_git": "Pulled from Git",
    "resource.push_git": "Pushed to Git",
    "resource.detach_git": "Detached Git source",
    "resource.set_git_watch": "Changed auto-deploy",
    "resource.add_volume": "Added volume",
    "resource.update_volume": "Updated volume mount",
    "resource.attach_volume": "Attached volume",
    "resource.detach_volume": "Detached volume",
    "resource.delete_volume": "Removed volume",
    "resource.add_config": "Added config",
    "resource.attach_config": "Attached config",
    "resource.update_config": "Updated config",
    "resource.detach_config": "Detached config",
    "resource.delete_config": "Deleted config",
    "resource.add_metrics": "Added database metrics",
    "resource.rename_postgres_role": "Renamed Postgres role",
    "resource.regenerate_password": "Regenerated database password",
    "resource.enable_query_statistics": "Enabled query statistics",
    "resource.add_pooler": "Added connection pooler",
    "resource.expose": "Enabled external connection",
    "resource.open_terminal": "Opened terminal",
    "s3_connection.create": "Created S3 connection",
    "s3_connection.update": "Updated S3 connection",
    "s3_connection.delete": "Deleted S3 connection",
    "sandbox.create": "Created sandbox",
    "sandbox.exec": "Ran command in sandbox",
    "sandbox.set_running": "Started or stopped sandbox",
    "sandbox.reveal_password": "Revealed sandbox password",
    "sandbox.retry": "Retried sandbox setup",
    "sandbox.destroy": "Destroyed sandbox",
    "sandbox_image.create": "Added sandbox image",
    "sandbox_image.delete": "Removed sandbox image",
    "user.create": "Created user",
    "user.update": "Updated user",
    "user.set_role": "Changed instance role of",
    "user.set_password": "Set password for",
    "user.ban": "Banned user",
    "user.unban": "Unbanned user",
    "user.sign_out": "Signed out user",
    "user.impersonate": "Impersonated user",
    "user.delete": "Deleted user",
    "volume.delete": "Deleted volume",
} as const;

export type AuditAction = keyof typeof auditActions;

/** What an organization's log can hold. The rest belongs to the install and has no organization. */
export const organizationAuditActions =
    // SAFETY: Object.keys returns exactly the keys of this literal.
    (Object.keys(auditActions) as AuditAction[]).filter(
        (action) => !/^(?:instance|user)\./u.test(action),
    );
