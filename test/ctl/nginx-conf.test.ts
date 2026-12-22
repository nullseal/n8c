import { test } from "node:test";
import { assert, assertEquals } from "./helpers/assert.ts";
import { parseNginxConf } from "../../src/ctl/core/nginx-conf.ts";
import { nginxVhost } from "../../src/ctl/templates/nginx.ts";

/** What `nginx -T` prints: each file after a comment line naming it, included files at the end. */
function dump(files: Record<string, string>): string {
  return Object.entries(files).map(([path, text]) => `# configuration file ${path}:\n${text}`)
    .join("\n");
}

const NGINX_CONF = `user www-data;
worker_processes auto;
events {
    worker_connections 768;
}
http {
    sendfile on;
    include /etc/nginx/conf.d/*.conf;
    include /etc/nginx/sites-enabled/*;
}
stream {
    server {
        listen 5432;
        proxy_pass 10.0.0.9:5432;
    }
}
`;

test("parseNginxConf reads n8c's own vhost from an nginx -T dump", () => {
  const vhost = nginxVhost({
    domain: "n8n.example.com",
    port: 5678,
    certificate: "/etc/ssl/certs/n8n.crt",
    certificateKey: "/etc/ssl/private/n8n.key",
    clientMaxBodySize: "16m",
    ipv6: true,
  });
  const conf = parseNginxConf(
    dump({ "/etc/nginx/nginx.conf": NGINX_CONF, "/etc/nginx/sites-enabled/n8n": vhost }),
  );
  assertEquals(conf.servers, [
    {
      listen: ["80", "[::]:80"],
      serverNames: ["n8n.example.com"],
      sslCertificate: null,
      sslCertificateKey: null,
      clientMaxBodySize: null,
      proxyPasses: [],
    },
    {
      listen: ["443 ssl http2", "[::]:443 ssl http2"],
      serverNames: ["n8n.example.com"],
      sslCertificate: "/etc/ssl/certs/n8n.crt",
      sslCertificateKey: "/etc/ssl/private/n8n.key",
      clientMaxBodySize: "16m",
      proxyPasses: ["http://127.0.0.1:5678"],
    },
  ]);
  assertEquals(conf.httpClientMaxBodySize, null);
  assertEquals(conf.upstreams.size, 0);
  assertEquals(conf.problems, []);
});

test("parseNginxConf reads upstreams, http-level sizes, quotes and comments", () => {
  const site = `# n8n, set up by hand
upstream n8n_backend {
    server localhost:5678 max_fails=3;
    keepalive 8;
}
server {
    listen 443 ssl; # TLS
    server_name "n8n.example.org" www.n8n.example.org;
    ssl_certificate     /etc/letsencrypt/live/n8n.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/n8n.example.org/privkey.pem;
    location / {
        client_max_body_size 50m;
        proxy_pass http://n8n_backend;
        proxy_set_header Connection '';
    }
    location /static/ { root /srv/www; }
}
`;
  const conf = parseNginxConf(dump({
    "/etc/nginx/nginx.conf": NGINX_CONF,
    "/etc/nginx/conf.d/upload.conf": "client_max_body_size 20m;\n",
    "/etc/nginx/sites-enabled/n8n.conf": site,
  }));
  assertEquals(conf.upstreams, new Map([["n8n_backend", ["localhost:5678"]]]));
  assertEquals(conf.httpClientMaxBodySize, "20m");
  assertEquals(conf.servers, [{
    listen: ["443 ssl"],
    serverNames: ["n8n.example.org", "www.n8n.example.org"],
    sslCertificate: "/etc/letsencrypt/live/n8n.example.org/fullchain.pem",
    sslCertificateKey: "/etc/letsencrypt/live/n8n.example.org/privkey.pem",
    clientMaxBodySize: "50m",
    proxyPasses: ["http://n8n_backend"],
  }]);
});

test("parseNginxConf skips stream servers and survives a stray brace, which it names", () => {
  const conf = parseNginxConf(`${NGINX_CONF}}\nserver { listen 8080; }\n`);
  assertEquals(conf.servers.map((s) => s.listen), [["8080"]]);
  assertEquals(conf.problems, ["nginx -T's output has a } that closes nothing"]);
});

const MAIN = `http {
    client_max_body_size 4m;
    include /etc/nginx/conf.d/*.conf;
    include sites-enabled/*;
}
`;

test("parseNginxConf reads an included file where it is included", () => {
  const conf = parseNginxConf(dump({
    "/etc/nginx/nginx.conf": MAIN,
    "/etc/nginx/sites-enabled/a": `server {
    listen 443 ssl;
    server_name a.example.org;
    include snippets/n8n.conf;
}
server {
    listen 443 ssl;
    server_name b.example.org;
    include /etc/nginx/snippets/n8n.conf;
    include /etc/nginx/snippets/tls-*.conf;
}
`,
    "/etc/nginx/snippets/n8n.conf": `client_max_body_size 99m;
location / { proxy_pass http://127.0.0.1:5678; }
`,
    "/etc/nginx/snippets/tls-b.conf": `ssl_certificate /etc/ssl/b.pem;
ssl_certificate_key /etc/ssl/b.key;
`,
  }));
  assertEquals(conf.problems, []);
  assertEquals(conf.httpClientMaxBodySize, "4m");
  assertEquals(
    conf.servers.map((s) => [s.serverNames, s.proxyPasses, s.clientMaxBodySize, s.sslCertificate]),
    [
      [["a.example.org"], ["http://127.0.0.1:5678"], "99m", null],
      [["b.example.org"], ["http://127.0.0.1:5678"], "99m", "/etc/ssl/b.pem"],
    ],
  );
});

test("parseNginxConf reads Lua blocks, quoted braces and ${} as nginx does", () => {
  const site = `server {
    listen 443 ssl;
    server_name a.example.org;
    add_header X-A "a #{ b";
    add_header X-B '}';
    return 301 https://\${host}/x;
    location /lua {
        content_by_lua_block {
            local t = { 1, 2 } -- a } in a comment
            if #t > 1 then ngx.say("}", '{', [[ } ]], [==[ { ]==]) end
            --[[ a long
                 comment } ]]
        }
    }
    location / { proxy_pass http://127.0.0.1:5678; }
}
server {
    listen 80;
    server_name b.example.org;
    client_max_body_size 5m;
}
`;
  const conf = parseNginxConf(
    dump({ "/etc/nginx/nginx.conf": MAIN, "/etc/nginx/sites-enabled/a": site }),
  );
  assertEquals(conf.problems, []);
  assertEquals(
    conf.servers.map((s) => [s.listen, s.serverNames, s.proxyPasses, s.clientMaxBodySize]),
    [
      [["443 ssl"], ["a.example.org"], ["http://127.0.0.1:5678"], null],
      [["80"], ["b.example.org"], [], "5m"],
    ],
  );
});

test("parseNginxConf names what it could not read for sure", () => {
  const conf = parseNginxConf(dump({
    "/etc/nginx/nginx.conf": `http {
    include sites-enabled/*;
    include /etc/nginx/missing.conf;
}
`,
    "/etc/nginx/sites-enabled/a": "server { listen 80; }\n}\n",
    "/etc/nginx/sites-enabled/b": 'server { listen 81; add_header X "open;\n',
    "/etc/nginx/sites-enabled/c": "server { listen 82; location / { content_by_lua_block { ",
    "/etc/nginx/sites-enabled/d": "server { listen 83; include /etc/nginx/sites-enabled/d; }\n",
    "/etc/nginx/orphan.conf": "server { listen 84; }\n",
  }));
  assertEquals(conf.problems, [
    "/etc/nginx/sites-enabled/a has a } that closes nothing",
    "/etc/nginx/sites-enabled/b has a quote that is not closed",
    "/etc/nginx/sites-enabled/c has a *_by_lua_block that does not end",
    "/etc/nginx/sites-enabled/d has includes nested more than 16 deep",
    "include /etc/nginx/missing.conf names no file that nginx -T printed",
    "nginx -T printed /etc/nginx/orphan.conf, but no include that discover read names it",
  ]);
  assert(conf.servers.some((s) => s.listen.includes("80")));
  assert(!conf.servers.some((s) => s.listen.includes("84")));
});

test("parseNginxConf splits words and unescapes them as nginx does", () => {
  const conf = parseNginxConf(dump({
    "/etc/nginx/nginx.conf": [
      "http {",
      "  server {",
      "    server_name a.example.org\u00a0b.example.org;",
      '    ssl_certificate "/etc/ssl/x\\n.pem";',
      "    ssl_certificate_key /etc/ssl/k\\d\\\\e\\;y.key;",
      "    location / { proxy_pass http://127.0.0.1:5678; }",
      "  }",
      "}",
    ].join("\n"),
  }));
  assertEquals(conf.problems, []);
  assertEquals(conf.servers[0].serverNames, ["a.example.org\u00a0b.example.org"]);
  assertEquals(conf.servers[0].sslCertificate, "/etc/ssl/x\n.pem");
  assertEquals(conf.servers[0].sslCertificateKey, "/etc/ssl/k\\d\\e\\;y.key");
});

test("parseNginxConf reads a glob's files in glob(3)'s order, and survives a bad range", () => {
  const server = (name: string) => `server { server_name ${name}; }`;
  const conf = parseNginxConf(dump({
    "/etc/nginx/nginx.conf": "http { include sites/b; include sites/*; include x/[z-a]*; }",
    "/etc/nginx/sites/b": server("b.example.org"),
    "/etc/nginx/sites/a": server("a.example.org"),
  }));
  assertEquals(conf.servers.map((s) => s.serverNames[0]), [
    "b.example.org",
    "a.example.org",
    "b.example.org",
  ]);
  assertEquals(conf.problems, [
    "include x/[z-a]* is a pattern discover could not read",
  ]);
});
