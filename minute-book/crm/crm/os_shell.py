"""OpenTin shell around the existing CRM screens."""
from html import escape as esc


def page(ctx,title,body,active,scripts):
    from .admin import NAV
    from .auth import can
    claims=ctx.environ['opentin.os_claims'];origin=claims['origin']
    nav=''.join(f"<a href='{path}' class='{'on' if path==active else ''}' {'aria-current=page' if path==active else ''}>{esc(label)}</a>"
                for path,label,permission in NAV if path!='/users' and can(ctx.user,permission))
    modules=[('Minute Book','/',True),('Inventory','/inventory/',claims['inventoryRead']),
             ('Accounting','/#accounting',claims['accounting']),('Analytics','/analytics/',claims['analyticsRead'])]
    links=''.join(f"<a class='os-module' href='{esc(origin+path)}'>{label}</a>" for label,path,allowed in modules if allowed)
    flash=''.join(f"<div class='flash {kind}' role='{'alert' if kind=='err' else 'status'}'>{esc(ctx.query[key])}</div>"
                  for key,kind in (('ok','ok'),('err','err')) if ctx.query.get(key))
    scripts=''.join(f"<script src='/static/{script}' defer></script>" for script in ('admin.js',*scripts,'os.js'))
    return (f"<!doctype html><html lang='en' data-theme='dark'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
        f"<meta name='robots' content='noindex,nofollow'><meta name='csrf' content='{esc(ctx.csrf)}'><title>{esc(title)} · CRM · OpenTin OS</title>"
        f"<link rel='stylesheet' href='/static/admin.css'><link rel='stylesheet' href='/static/os-chrome.css'>"
        f"<link rel='stylesheet' href='/static/os-shell.css'><link rel='stylesheet' href='/static/pathworks-theme.css'><meta name='theme-color' content='#050a13'>{scripts}</head><body class='opentin-os os-crm' data-crm-base='/crm' data-can-write='{str(claims['crmWrite']).lower()}'>"
        f"<div class='shell'><aside class='rail' id='crm-sidebar'><a class='brand' href='/'><img src='{esc(origin)}/opentin-logo.png' width='36' height='36' alt=''>"
        f"<span>OpenTin OS<small>CRM</small></span></a><button class='crm-close' type='button' aria-label='Close CRM navigation'>×</button>"
        f"<nav aria-label='CRM navigation'>{nav}</nav><div class='rail-foot'><span class='mode'>Sending disabled</span>"
        f"<span>{esc(ctx.user['name'])}</span><a href='{esc(origin)}/#settings'>Account settings</a>"
        f"<button type='button' class='link' data-os-logout>Sign out</button><p data-logout-error role='alert' hidden></p></div></aside>"
        f"<div class='crm-frame'><header class='crm-topbar'><button class='crm-menu' aria-label='Open CRM navigation' aria-expanded='false' aria-controls='crm-sidebar' type='button'>☰</button>"
        f"<span>OpenTin OS <span aria-hidden='true'>/</span> <strong>CRM</strong></span></header><nav class='os-modules' aria-label='OpenTin OS workspaces'>{links}"
        f"<span class='os-module is-current' aria-current='page'>CRM</span></nav>"
        f"<div class='crm-notice' role='note'>Email, SMS and automation execution are disabled. Contacts, pipelines and drafts are available.</div>"
        f"<main id='main' class='content'>{flash}{body}</main></div></div></body></html>")
