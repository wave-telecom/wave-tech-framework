# Cliente de sessão de serviço (`@wave-tech/framework/clients`)

O `ServiceSessionClient` troca a API key de um serviço por um token de serviço da Wave Auth API
(`POST /auth/session` com `{ audience }`) e chama a API de destino com
`Authorization: Bearer <token>`. Cada instância do serviço pede uma sessão na primeira chamada e
uma por validade do token, nunca uma por requisição.

## Uso

Crie **um cliente por processo e audiência** e reaproveite-o em todas as chamadas. Num container
de injeção de dependência, registre-o como singleton: um cliente criado por requisição pede uma
sessão por requisição. Uma segunda instância com o mesmo `baseUrl` e a mesma `audience` no mesmo
processo registra um `warn`.

A API key vem do Secret Manager, lida pelo serviço na partida. Nunca de variável de ambiente,
repositório ou configuração em texto puro.

```ts
import { ServiceSessionClient } from '@wave-tech/framework/clients';

const usageApi = new ServiceSessionClient({
  baseUrl: 'https://api.sabesp.bemobiwave.com/auth',
  audience: 'wave-usage-api',
  apiKey: await secretManager.read('ami-wave-usage-api-key'),
});

const response = await usageApi.fetch(`${usageApiUrl}/api/private/consumptions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(consumptions),
});
```

| Opção | Obrigatória | O que é |
| --- | --- | --- |
| `baseUrl` | sim | raiz da Auth API, a mesma `AUTH_API_BASE_URL` do `WaveAuthPermissionValidator`; https (http só em `localhost` ou `127.0.0.1`). O cliente acrescenta o caminho da própria Auth API, `/auth/session`. Atrás do load balancer do tenant a raiz é `https://<domínio>/auth`, que o load balancer reescreve para `/`, então a troca vai para `https://<domínio>/auth/auth/session`; direto no Cloud Run, a raiz é a URL do serviço |
| `audience` | sim | audiência do token, por exemplo `wave-usage-api` |
| `apiKey` | sim | API key do serviço, com `auth.session.create` e as permissões das rotas que ele chama |
| `timeoutMs` | não | tempo máximo da troca, 5000 por padrão |

### Com axios

```ts
api.interceptors.request.use(async (config) => {
  config.headers.Authorization = `Bearer ${await usageApi.getToken()}`;
  return config;
});

api.interceptors.response.use(undefined, async (error) => {
  const config = error.config;
  if (error.response?.status !== 401 || config.retriedWithNewSession) {
    throw error;
  }
  const rejected = String(config.headers.Authorization).replace('Bearer ', '');
  const renewed = await usageApi.renewAfterUnauthorized(rejected);
  if (renewed === rejected) {
    throw error;
  }
  config.retriedWithNewSession = true;
  config.headers.Authorization = `Bearer ${renewed}`;
  return api.request(config);
});
```

## Comportamento

| Situação | O que o cliente faz |
| --- | --- |
| Primeira chamada, ou várias simultâneas sem token | uma só troca; todas usam o mesmo token, ou recebem o mesmo erro |
| Token passou do ponto de renovação, sorteado entre 75% e 85% da validade | usa o token atual e renova em segundo plano |
| Faltam menos que o menor entre 30 s e 10% da validade | a chamada espera o token novo |
| Renovação falha com token ainda válido | mantém o token atual e tenta de novo depois de 60 s |
| API de destino responde 401 | renova uma vez e repete a chamada; no máximo uma renovação forçada por minuto; o segundo 401 volta para quem chamou |
| Auth API responde 3xx (o redirect não é seguido), 4xx exceto 429, ou um token sem `typ: at+jwt`, de outra audiência ou com menos de 60 s de vida | `ServiceSessionRejectedError`, repetido sem nova troca por 60 s |
| Auth API responde 5xx ou 429, falha de rede ou timeout, sem token válido | `ServiceSessionUnavailableError`, repetido sem nova troca por 5 s |

O token e a API key nunca vão para os logs.

## Trocar a API key do serviço

O cliente lê a key só na criação. Para trocar: crie a key nova na Auth API, grave uma nova versão
do secret, faça o redeploy do serviço e só então revogue a antiga.
