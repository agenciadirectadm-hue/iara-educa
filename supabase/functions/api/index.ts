// IARA Educa — gateway da API (Edge Function `api`).
// O front-end não guarda nenhuma chave do Supabase: fala apenas com este gateway.
// Rotas:
//   GET    /health
//   POST   /session          { persona, unit_id? }     → cria sessão de demonstração (token opaco)
//   DELETE /session                                     → encerra a sessão
//   POST   /rpc/:fn          { ...args }               → executa api.<fn>(args) com RLS do perfil
//   POST   /iara/message     { conversation_id, text, action? } → agente IARA (WhatsApp simulado / portal)
//   POST   /geo/localizar    { cep?, logradouro?, ... } → CEP e coordenada do endereço do cadastro (ver geo.ts)
//   POST   /rotas            { lat, lng, unidades?|proximas?, geometria_unidade? } → linha reta, a pé e de carro (ver rotas.ts)
//   POST   /rotas/fila       { unidades? }             → rotas da fila ativa em lote (Secretaria)
//   GET    /rotas/status                               → situação do motor de rotas
//   GET    /oraculo                                    → Oráculo do Prefeito: modo (Claude ou regras), áudio e histórico
//   POST   /oraculo          { pergunta } | { audio_base64, audio_tipo } → números consolidados do município (ver oraculo.ts)
//   POST   /mcp[/<chave>]    JSON-RPC 2.0                → servidor MCP do Oráculo: chave de conexão permanente (no endereço ou em
//                                                         Authorization: Bearer) ou a sessão do Prefeito
//   POST   /ponto/biometria/opcoes · /ponto/biometria/cadastrar · /ponto/marcar → ponto com a biometria do aparelho (ver ponto.ts)
//   *      /whatsapp/...                               → ponte do WhatsApp real (ver whatsapp.ts)
import { asSystem, callApi, gravarRotas, mapDbError, modoDemo, sql, type RequestMeta } from "./db.ts";
import { Agent, type ConvSnapshot } from "./iara.ts";
import { audioDisponivel, handleWhatsApp } from "./whatsapp.ts";
import { localizarEndereco } from "./geo.ts";
import { ARQUIVO_MAX_BYTES, descartarArquivos, guardarArquivo, lerArquivo } from "./arquivos.ts";
import {
  assistir as iaraflixAssistir, assistirFamilia as videosAssistir, autorizarEnvio as iaraflixAutorizarEnvio, autorizarEnvioFamilia as videosAutorizarEnvio,
  confirmarEnvio as iaraflixConfirmarEnvio, confirmarEnvioFamilia as videosConfirmarEnvio,
} from "./iaraflix.ts";
import { PROVEDOR, distanciasComPrazo, distanciasComRotas, rota, rotasDaFila } from "./rotas.ts";
import { claudeDisponivel, mcp, perguntarOraculo, statusOraculo } from "./oraculo.ts";
import { pontoBiometria } from "./ponto.ts";
import { acessoAtivo, emitirPasse, idDoPasse, passeValido, senhaConfere } from "./acesso.ts";

/** Sem sessão, com a senha de acesso ligada: só a verificação pública de declarações e certificados (QR code) e os números da entrada. */
const RPC_SEM_SENHA = new Set(["declaracao_verificar", "declaracao_ver", "certificado_ver", "bootstrap"]);
const semPasse = (req: Request) => passeValido(req.headers.get("x-iara-acesso"));

type Entrada = { evento: string; passe?: string | null; perfil?: string | null; detalhe?: string | null; user_id?: string | null };
/** Registro de entradas no portal (099.22): o banco põe a localização aproximada do IP. Falha aqui não atrapalha quem entra. */
function registrarEntrada(meta: RequestMeta, e: Entrada): Promise<void> {
  const job = sql`select iara.acesso_registrar(${sql.json({ ...e, ip: meta.ip, aparelho: meta.ua } as never)}::jsonb)`
    .then(() => undefined)
    .catch((err) => console.error("registro de entrada", err?.message));
  (globalThis as unknown as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil?.(job);
  return job;
}

// CORS restrito (SEC-AT-03): só o ambiente local e os domínios de CORS_ORIGINS (produção).
// Desde 07/12/2026 o portal roda só no computador do Rob: o endereço público (GitHub Pages) saiu daqui e o Pages foi
// desligado. Para voltar a publicar, grave o segredo CORS_ORIGINS=https://agenciadirectadm-hue.github.io e rode o fluxo
// "Publicar no GitHub Pages" à mão. A ponte do WhatsApp e o Oráculo pelo Claude falam de servidor para servidor (sem
// Origin) e não dependem disto.
const ORIGENS = new Set((Deno.env.get("CORS_ORIGINS") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?$/;
function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin");
  return {
    ...(o && (ORIGENS.has(o) || LOCAL.test(o)) ? { "Access-Control-Allow-Origin": o } : {}),
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "content-type, x-iara-session, x-iara-acesso, x-request-id, authorization, mcp-protocol-version",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Max-Age": "86400",
  };
}
const SEGURANCA = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };
type Json = (data: unknown, status?: number, extra?: Record<string, string>) => Response;
const jsonPara = (req: Request): Json => (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors(req), ...SEGURANCA, "content-type": "application/json; charset=utf-8", ...extra } });

// IP do cliente: a Cloudflare na frente do Supabase preenche cf-connecting-ip (forjar esse cabeçalho é recusado na borda;
// x-forwarded-for enviado pelo cliente é substituído) — conferido em 07/10/2026
function ipDe(req: Request): string {
  return (req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ?? (req.headers.get("x-forwarded-for") ?? "").split(",")[0]).trim() || "desconhecido";
}

// Limites (SEC-AT-01), contados no banco (vale para todas as instâncias). Janela fixa: [chave, máximo, segundos].
function limitesPara(path: string, ip: string, token: string | null): [string, number, number][] {
  const l: [string, number, number][] = [];
  if (path.startsWith("/whatsapp/")) return l; // ponte autenticada por segredo; o limite é por telefone (whatsapp.ts)
  l.push([`ip:${ip}`, 3000, 300]);
  if (token) l.push([`sessao:${token.slice(0, 16)}`, 900, 60]);
  if (path === "/session") l.push([`nova-sessao:${ip}`, 40, 600]);
  if (path === "/iara/message") l.push([`iara:${ip}`, 120, 60]);
  if (path === "/arquivo") l.push([`envio:${ip}`, 60, 600]);
  if (path === "/iaraflix/assistir") l.push([`iaraflix:${ip}`, 240, 60]);
  if (path.startsWith("/iaraflix/envio") || path.startsWith("/videos/envio")) l.push([`iaraflix-envio:${ip}`, 60, 600]);
  if (path === "/videos/assistir") l.push([`videos:${ip}`, 240, 60]);
  // o Oráculo chama o Claude (custo por pergunta): poucas por minuto
  if (path === "/oraculo") l.push([`oraculo:${ip}`, 20, 60]);
  if (path.startsWith("/mcp")) l.push([`mcp:${ip}`, 120, 60]);
  if (path.startsWith("/ponto/")) l.push([`ponto:${ip}`, 60, 60]);
  // verificação pública de declaração: poucas tentativas por IP (o código tem 60 bits; isto barra varredura)
  if (path === "/rpc/declaracao_verificar") l.push([`verificar:${ip}`, 30, 600]);
  if (path.startsWith("/rotas") || path === "/geo/localizar") l.push([`rotas:${ip}`, 120, 60]);
  return l;
}
// pré-limite por instância, em memória (barato, antes de tocar no banco): segura rajadas de um mesmo IP
const rajadas = new Map<string, number[]>();
function rajada(ip: string, max = 40, janelaMs = 10_000): boolean {
  const agora = Date.now();
  const h = (rajadas.get(ip) ?? []).filter((t) => agora - t < janelaMs);
  h.push(agora);
  rajadas.set(ip, h);
  if (rajadas.size > 5000) rajadas.clear();
  return h.length > max;
}

async function excedeu(limites: [string, number, number][]): Promise<string | null> {
  if (!limites.length) return null;
  try {
    const r = await sql`select iara.taxa(${limites.map((x) => x[0])}::text[], ${limites.map((x) => x[1])}::int[], ${limites.map((x) => x[2])}::int[]) as k`;
    return (r[0]?.k as string | null) ?? null;
  } catch (e) {
    console.error("limite", (e as Error).message); // falha do contador não derruba o atendimento
    return null;
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let statusRotas: { em: number; valor: unknown } | null = null;

// Rotinas periódicas: expiração de ofertas e atualização temporal do modo demonstração
let lastHousekeeping = 0;
let housekeepingRunning: Promise<void> | null = null;
function housekeeping(meta: RequestMeta) {
  if (housekeepingRunning || Date.now() - lastHousekeeping < 5 * 60_000) return housekeepingRunning;
  lastHousekeeping = Date.now();
  housekeepingRunning = asSystem(null, meta, (tx) => tx`select iara.housekeeping() as r`)
    .then(() => descartarArquivos(meta).catch((e) => console.error("descarte de arquivos", e?.message)))
    .then(() => undefined)
    .catch((e) => console.error("housekeeping", e?.message))
    .finally(() => {
      housekeepingRunning = null;
    });
  return housekeepingRunning;
}

// Rotas que faltam na fila (inscrição nova, mudança de endereço — por qualquer canal): calculadas em segundo plano,
// no máximo a cada 2 min por instância; com o critério medido pela rota, a fila se reordena sozinha.
let ultimaRotas = 0;
let rotasRodando = false;
function rotasPendentes(meta: RequestMeta) {
  if (rotasRodando || Date.now() - ultimaRotas < 2 * 60_000) return;
  ultimaRotas = Date.now();
  rotasRodando = true;
  const pendentes = (_fn: string, a: unknown) =>
    asSystem(null, meta, (tx) => tx`select iara.rotas_pendentes(${sql.json((a ?? {}) as never)}::jsonb) as r`).then((r) => r[0]?.r);
  const job = rotasDaFila(pendentes, gravarRotas(null, meta), { tempo_s: 40 })
    .then((r) => { if (r.calculadas || r.erro) console.log("rotas pendentes", JSON.stringify(r)); })
    .catch((e) => console.error("rotas pendentes", e?.message))
    .finally(() => { rotasRodando = false; });
  (globalThis as unknown as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil?.(job);
}

// bearer: o servidor MCP aceita a chave da sessão também em Authorization: Bearer (é como os clientes MCP a enviam)
async function resolveUser(req: Request, bearer = false): Promise<{ userId: string | null; expired: boolean }> {
  const token = req.headers.get("x-iara-session") ??
    (bearer ? (req.headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1] ?? null : null);
  if (!token) return { userId: null, expired: false };
  const hash = await sha256(token);
  const rows = await sql`select iara.session_resolve(${hash}) as uid`;
  const uid = (rows[0]?.uid as string | null) ?? null;
  return { userId: uid, expired: !uid };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  const json = jsonPara(req);
  const url = new URL(req.url);
  let path = url.pathname.replace(/^.*?\/api(?=\/|$)/, "") || "/";
  const meta: RequestMeta = {
    rid: (req.headers.get("x-request-id") ?? crypto.randomUUID()).slice(0, 80),
    ip: ipDe(req),
    ua: (req.headers.get("user-agent") ?? "").slice(0, 300),
  };

  // tamanho do corpo (SEC-AT-02): 1 MB; a entrada do WhatsApp aceita áudio (até 16 MB)
  const limiteCorpo = path === "/whatsapp/entrada" ? 16_000_000 : path === "/arquivo" ? ARQUIVO_MAX_BYTES + 4096
    : path === "/oraculo" ? 6_000_000 : 1_000_000;
  if (Number(req.headers.get("content-length") ?? "0") > limiteCorpo) {
    // o proxy da plataforma só devolve a resposta depois que o corpo é lido: descarta sem guardar
    try { for await (const _ of req.body ?? []) { /* descarta */ } } catch { /* conexão encerrada */ }
    return json({ error: "Conteúdo grande demais." }, 413);
  }

  // Uma URL só para todas as funções, com o nome no corpo: o navegador guarda o preflight de CORS por URL, então cada função nova
  // numa URL própria custava uma ida a mais ao servidor. Limites e rotinas seguem vendo /rpc/<função>; a rota antiga continua valendo.
  let argsRpc: unknown;
  if (path === "/rpc" && req.method === "POST") {
    const corpo = await req.json().catch(() => ({}));
    path = `/rpc/${String(corpo?.fn ?? "")}`;
    argsRpc = corpo?.args ?? {};
  }

  try {
    if (path !== "/health") {
      if (!path.startsWith("/whatsapp/") && rajada(meta.ip)) {
        return json({ error: "Muitas requisições em pouco tempo. Aguarde um instante e tente de novo.", code: "RATE_LIMIT" }, 429, { "retry-after": "10" });
      }
      const k = await excedeu(limitesPara(path, meta.ip, req.headers.get("x-iara-session")));
      if (k) return json({ error: "Muitas requisições em pouco tempo. Aguarde um instante e tente de novo.", code: "RATE_LIMIT" }, 429, { "retry-after": "60" });
    }

    if (path === "/health") {
      const rows = await sql`select now() as now, iara.rule_version() as rules`;
      return json({ ok: true, ...rows[0], audio: audioDisponivel(), oraculo_claude: claudeDisponivel() });
    }

    const hk = housekeeping(meta);
    rotasPendentes(meta);
    if (hk && path.startsWith("/rpc/dashboard")) await hk;

    // senha de acesso ao portal: GET diz se está ligada; POST confere a senha e devolve o passe do aparelho
    if (path === "/acesso" && req.method === "GET") return json({ ativo: acessoAtivo() });
    if (path === "/acesso" && req.method === "POST") {
      if (!acessoAtivo()) return json({ ok: true, ativo: false, passe: null });
      // só as tentativas de senha contam: a senha é pedida a cada abertura, e uma repartição inteira pode sair pelo mesmo IP
      if (await excedeu([[`acesso:${meta.ip}`, 30, 600]])) {
        await registrarEntrada(meta, { evento: "TENTATIVAS_DEMAIS" });
        return json({ error: "Muitas tentativas. Aguarde alguns minutos e tente de novo.", code: "RATE_LIMIT" }, 429, { "retry-after": "60" });
      }
      const body = await req.json().catch(() => ({}));
      const senha = String(body?.senha ?? "").slice(0, 200);
      if (!senha || !(await senhaConfere(senha))) {
        await registrarEntrada(meta, { evento: "SENHA_ERRADA" });
        await new Promise((r) => setTimeout(r, 700));
        return json({ error: "Senha incorreta.", code: "ACESSO_NEGADO" }, 401);
      }
      const passe = await emitirPasse();
      await registrarEntrada(meta, { evento: "SENHA_CERTA", passe: idDoPasse(passe) });
      return json({ ok: true, ativo: true, passe });
    }

    if (path === "/session" && req.method === "POST") {
      if (!(await semPasse(req))) {
        await registrarEntrada(meta, { evento: "BARRADO" });
        return json({ error: "Este portal pede a senha de acesso.", code: "ACESSO_NECESSARIO" }, 401);
      }
      const body = await req.json().catch(() => ({}));
      const persona = String(body?.persona ?? "");
      const unitId = body?.unit_id != null ? Number(body.unit_id) : null;
      const token = newToken();
      const hash = await sha256(token);
      const created = await asSystem(null, meta, (tx) => tx`select iara.session_create(${persona}, ${unitId}, ${hash}, ${meta.ua}) as r`);
      const userId = (created[0]?.r as { user_id: string }).user_id;
      const me = await callApi(userId, meta, "me", {});
      registrarEntrada(meta, {
        evento: "PERFIL_ABERTO", perfil: persona, detalhe: (me as { unit?: { name?: string } } | null)?.unit?.name ?? null,
        passe: acessoAtivo() ? idDoPasse(req.headers.get("x-iara-acesso")) : null,
      });
      return json({ token, me });
    }

    if (path === "/session" && req.method === "DELETE") {
      const token = req.headers.get("x-iara-session");
      if (token) await sql`select iara.session_revoke(${await sha256(token)})`;
      return json({ ok: true });
    }

    // arquivos: envio (PDF ou foto) e leitura, sempre com a sessão e o escopo conferidos no banco
    if (path === "/arquivo" && req.method === "POST") {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sua sessão expirou. Entre novamente.", code: "SESSION_EXPIRED" }, 401);
      const q = url.searchParams;
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length > ARQUIVO_MAX_BYTES) return json({ error: "Arquivo maior que 10 MB." }, 413);
      const r = await guardarArquivo(userId, meta, bytes, {
        finalidade: q.get("finalidade") ?? "", student_id: q.get("student_id"), staff_id: q.get("staff_id"), doc_type: q.get("doc_type"),
        origem: q.get("origem"), nome: q.get("nome"),
      });
      return json(r);
    }
    // IARAFLIX: link curto do vídeo da aula (o banco confere a trilha do perfil) e envio direto ao Storage pela gestão
    if (path.startsWith("/iaraflix/") && req.method === "POST") {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sua sessão expirou. Entre novamente.", code: "SESSION_EXPIRED" }, 401);
      const corpo = await req.json().catch(() => ({})) as Record<string, unknown>;
      if (path === "/iaraflix/assistir") return json(await iaraflixAssistir(userId, meta, String(corpo.aula_id ?? "")));
      if (path === "/iaraflix/envio") return json(await iaraflixAutorizarEnvio(userId, meta, corpo));
      if (path === "/iaraflix/envio/confirmar") return json(await iaraflixConfirmarEnvio(userId, meta, corpo));
    }

    // vídeos da SEDUC para as famílias: assistir vale sem login (conteúdo público; com a senha do portal ligada, pede o passe); enviar é da gestão
    if (path.startsWith("/videos/") && req.method === "POST") {
      const { userId, expired } = await resolveUser(req);
      if (expired) return json({ error: "Sua sessão expirou. Entre novamente.", code: "SESSION_EXPIRED" }, 401);
      const corpo = await req.json().catch(() => ({})) as Record<string, unknown>;
      if (path === "/videos/assistir") {
        if (!userId && !(await semPasse(req))) return json({ error: "Este portal pede a senha de acesso.", code: "ACESSO_NECESSARIO" }, 401);
        return json(await videosAssistir(userId, meta, String(corpo.id ?? "")));
      }
      if (!userId) return json({ error: "Sua sessão expirou. Entre novamente.", code: "SESSION_EXPIRED" }, 401);
      if (path === "/videos/envio") return json(await videosAutorizarEnvio(userId, meta, corpo));
      if (path === "/videos/envio/confirmar") return json(await videosConfirmarEnvio(userId, meta, corpo));
    }

    const arq = path.match(/^\/arquivo\/([0-9a-f-]{36})$/);
    if (arq && req.method === "GET") {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sua sessão expirou. Entre novamente.", code: "SESSION_EXPIRED" }, 401);
      const a = await lerArquivo(userId, meta, arq[1]);
      return new Response(a.corpo, {
        headers: {
          ...cors(req), "content-type": a.mime, "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(a.nome)}`,
          "cache-control": "private, max-age=300", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        },
      });
    }

    if (path.startsWith("/rpc/") && req.method === "POST") {
      const fn = path.slice(5);
      const { userId, expired } = await resolveUser(req);
      if (expired) return json({ error: "Sua sessão expirou. Escolha um perfil novamente.", code: "SESSION_EXPIRED" }, 401);
      if (!userId && !RPC_SEM_SENHA.has(fn) && !(await semPasse(req))) {
        return json({ error: "Este portal pede a senha de acesso.", code: "ACESSO_NECESSARIO" }, 401);
      }
      const args = argsRpc !== undefined ? argsRpc : await req.json().catch(() => ({}));
      const result = await callApi(userId, meta, fn, args);
      return json(result ?? {});
    }

    if (path === "/iara/message" && req.method === "POST") {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sessão necessária para conversar com a IARA.", code: "SESSION_EXPIRED" }, 401);
      const body = await req.json().catch(() => ({}));
      const text = String(body?.text ?? "").slice(0, 2000);
      const action = body?.action ? String(body.action).slice(0, 200) : null;
      if (!text.trim() && !action) return json({ error: "Mensagem vazia." }, 422);

      const snap = (await callApi(userId, meta, "iara_send", {
        conversation_id: body?.conversation_id, body: text || action, payload: action ? { action } : {},
      })) as ConvSnapshot;

      // Atendimento humano ativo ou pendente: a IARA não responde (evita disputa com o servidor)
      if (snap.state === "HUMAN_ACTIVE" || snap.state === "HUMAN_PENDING") {
        const conv = (await callApi(userId, meta, "conversation_detail", { id: snap.conversation_id })) as object;
        return json({ ...conv, bot_paused: true });
      }

      const chamar = (fn: string, args: unknown) => callApi(userId, meta, fn, args);
      const agent = new Agent(chamar, snap, distanciasComPrazo(chamar, gravarRotas(userId, meta)), { demo: await modoDemo() });
      await agent.handle(text, action);
      const saved = await asSystem(userId, meta, (tx) =>
        tx`select iara.agent_reply(${snap.conversation_id}::uuid, ${sql.json(agent.messages as never)}::jsonb,
                                   ${sql.json({ ...agent.patch, context: agent.ctx } as never)}::jsonb, ${sql.json(agent.tools as never)}::jsonb) as r`);
      return json(saved[0]?.r ?? {});
    }

    // localização de endereço do cadastro (CEP e geocodificação); só o endereço sai para o serviço externo
    if (path === "/geo/localizar" && req.method === "POST") {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sessão necessária.", code: "SESSION_EXPIRED" }, 401);
      const body = await req.json().catch(() => ({}));
      return json(await localizarEndereco(body ?? {}));
    }

    // distâncias: linha reta (banco) + rotas a pé e de carro (motor OSRM), guardadas no cache
    if ((path === "/rotas" || path === "/rotas/fila") && req.method === "POST") {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sessão necessária.", code: "SESSION_EXPIRED" }, 401);
      const corpo = await req.json().catch(() => ({}));
      const api = (fn: string, a: unknown) => callApi(userId, meta, fn, a);
      const gravar = gravarRotas(userId, meta);
      return json(path === "/rotas" ? await distanciasComRotas(api, gravar, corpo ?? {}) : await rotasDaFila(api, gravar, corpo ?? {}));
    }

    // situação do motor de rotas (a pé e de carro): uma rota mínima em cada perfil, guardada por 10 min
    if (path === "/rotas/status" && req.method === "GET") {
      if (!statusRotas || Date.now() - statusRotas.em > 600_000) {
        const a = { lat: -23.4254, lng: -51.9617 }, b = { lat: -23.4051, lng: -51.9387 };
        const teste = async (modo: "A_PE" | "CARRO") => {
          const t0 = Date.now();
          try { const r = await rota(modo, a, b); return { ok: r.distancia_m != null, distancia_m: r.distancia_m, ms: Date.now() - t0 }; }
          catch (e) { return { ok: false, erro: (e as Error).message, ms: Date.now() - t0 }; }
        };
        statusRotas = { em: Date.now(), valor: { provedor: PROVEDOR, a_pe: await teste("A_PE"), carro: await teste("CARRO") } };
      }
      return json(statusRotas.valor);
    }

    // Oráculo do Prefeito: texto ou áudio → números consolidados (Claude Opus 5.5 quando há chave; regras do banco sem ela)
    if (path === "/oraculo" && (req.method === "POST" || req.method === "GET")) {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sua sessão expirou. Entre novamente.", code: "SESSION_EXPIRED" }, 401);
      const api = (fn: string, a: unknown) => callApi(userId, meta, fn, a);
      if (req.method === "GET") return json(await statusOraculo(api));
      const r = await perguntarOraculo(api, (await req.json().catch(() => ({}))) ?? {});
      return r.error ? json({ error: r.error }, Number(r.status ?? 422)) : json(r);
    }

    // servidor MCP do Oráculo: as mesmas ferramentas, para o assistente do Prefeito (a permissão é conferida a cada chamada).
    // Conexão permanente: chave iara_mcp_… no endereço (conector "sem login") ou em Authorization: Bearer; também aceita a sessão.
    const rotaMcp = path.match(/^\/mcp(?:\/(iara_mcp_[A-Za-z0-9_-]{20,80}))?$/);
    if (rotaMcp) {
      if (req.method !== "POST") return json({ error: "Use POST com JSON-RPC 2.0." }, 405, { allow: "POST, OPTIONS" });
      const bearer = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;
      const chave = rotaMcp[1] ?? (bearer?.startsWith("iara_mcp_") ? bearer : null);
      const { userId, expired } = chave
        ? { userId: ((await sql`select iara.oraculo_chave_resolver(${await sha256(chave)}) as uid`)[0]?.uid as string | null) ?? null, expired: false }
        : await resolveUser(req, true);
      if (!userId || expired) {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Conexão do Oráculo inválida ou revogada. Crie uma nova na página do Oráculo." } }, 401);
      }
      const corpo = await req.json().catch(() => undefined);
      if (corpo === undefined) return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido." } }, 400);
      // registro de entradas: cada consulta pela conexão permanente conta (uma linha por conexão e por hora)
      const chamadas = (Array.isArray(corpo) ? corpo : [corpo]) as { method?: string }[];
      if (chave && chamadas.some((c) => c?.method === "tools/call")) registrarEntrada(meta, { evento: "ORACULO_MCP", user_id: userId });
      const r = await mcp((fn: string, a: unknown) => callApi(userId, meta, fn, a), corpo);
      return r == null ? new Response(null, { status: 202, headers: { ...cors(req), ...SEGURANCA } }) : json(r);
    }

    // ponto com a biometria do aparelho: a credencial fica presa ao domínio do portal que chamou (só os da lista de CORS)
    const ponto = path.match(/^\/ponto\/(?:biometria\/)?(opcoes|cadastrar|marcar)$/);
    if (ponto && req.method === "POST") {
      const { userId, expired } = await resolveUser(req);
      if (!userId || expired) return json({ error: "Sua sessão expirou. Entre novamente.", code: "SESSION_EXPIRED" }, 401);
      const origem = req.headers.get("origin") ?? "";
      if (!(ORIGENS.has(origem) || LOCAL.test(origem))) return json({ error: "Abra o ponto pelo portal do IARA Educa." }, 403);
      return json(await pontoBiometria(ponto[1], userId, meta, origem, (await req.json().catch(() => ({}))) ?? {}));
    }

    const wa = await handleWhatsApp(path, req, meta, json);
    if (wa) return wa;

    return json({ error: "Rota não encontrada." }, 404);
  } catch (e) {
    const mapped = mapDbError(e);
    return json({ error: mapped.message, code: mapped.code }, mapped.status);
  }
});
