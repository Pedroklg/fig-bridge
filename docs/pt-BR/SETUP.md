# Setup do fig-bridge (pt-BR)

> O fig-bridge é um projeto open source independente. Não tem afiliação, endorso ou patrocínio da Figma, Inc. Figma é marca da Figma, Inc.

**Uso pretendido.** O fig-bridge serve para extrair designs de arquivos que você tem permissão de acessar e usar, no seu próprio trabalho de desenvolvimento. Ele respeita as permissões do Figma: só lê o que a sua conta já enxerga. Em arquivos só de leitura, o plugin roda apenas pelo Dev Mode, que exige assento Dev ou Full. Ele nunca edita arquivos. Você é responsável por seguir os termos do Figma e as regras da organização dona do arquivo.

**Privacidade e segurança.** Tudo roda localmente e o servidor aceita apenas endereços de loopback (`127.0.0.1`, `localhost` ou `::1`; qualquer outro valor em `host` cai para `127.0.0.1`). Todas as rotas HTTP locais (exceto `/health` e `OPTIONS`) exigem um segredo compartilhado gerado por instalação (`FIG_BRIDGE_SECRET`, no cabeçalho `X-Fig-Bridge-Secret`, salvo em `~/.fig-bridge/.env` e embutido no plugin; não compartilhe). O servidor também valida `Host` (somente loopback na porta configurada, contra DNS rebinding) e `Origin` (apenas ausente ou `null`, a origem do iframe do plugin; qualquer outra recebe 403), além de limitar o tamanho dos corpos de requisição (1 MB em `/event` e `/rpc`; 512 MB em `/result`). Nada é enviado a terceiros; as únicas chamadas externas são as tools REST opcionais para `api.figma.com`, com o seu token. Snapshots e exports ficam na sua máquina. Não faça commit de `.figma/` nem de `figma-exports/`: podem conter designs confidenciais.

Documentação completa (em inglês): [README.md](../../README.md).

Três cenários. Escolha o seu, siga só a seção dele e depois vá para **Testar**.

| Cenário | Figma | Claude Code |
| --- | --- | --- |
| [A. Windows](#a-windows) | Figma Desktop | Windows (PowerShell) |
| [B. WSL](#b-wsl) | Figma Desktop no Windows | Linux dentro do WSL |
| [C. Linux](#c-linux) | Cliente da comunidade (veja a seção) | Linux |

**Requisitos de todos:**
- Node.js 18 ou mais novo (recomendado 22) e o [Claude Code](https://docs.claude.com/en/docs/claude-code/setup) instalado.
- O plugin é de desenvolvimento, então precisa de um Figma desktop: não roda no Figma pelo navegador.
- Em arquivos onde você só tem leitura, abra o arquivo no **Dev Mode** (exige assento Dev ou Full) e rode o plugin por lá.

Primeiro, clone o repositório:

```
git clone https://github.com/Pedroklg/fig-bridge.git
```

O instalador copia o projeto para `~/.fig-bridge`, cria `~/.fig-bridge/.env` a partir de `.env.example` e `~/.fig-bridge/config.json` (`{}`) se ainda não existirem, gera um segredo compartilhado (`FIG_BRIDGE_SECRET`), gera o plugin com a porta e o segredo configurados, instala as duas skills em `~/.claude/skills/` e registra o MCP com `claude mcp add fig-bridge -s user`.

---

## A. Windows

1. Instale o Node.js, se ainda não tiver:
   ```powershell
   winget install OpenJS.NodeJS.LTS
   ```
2. Abra o PowerShell na pasta clonada e rode o instalador:
   ```powershell
   cd fig-bridge
   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -WithCompare
   ```
   - `-WithCompare` instala as ferramentas de medição e comparação (Playwright + Chromium). Pode tirar se não for usar.
   - `-Token` pede o token do Figma sem mostrar na tela. É opcional (veja [Token](#token-opcional)).
   - `-NoSkill` não instala as skills.
3. No **Figma Desktop**: menu **Plugins → Development → Import plugin from manifest…** e escolha `C:\Users\<usuário>\.fig-bridge\plugin\manifest.json`. O instalador mostra o caminho exato no final.

## B. WSL

O Claude Code roda no Linux do WSL e o Figma Desktop roda no Windows. O WSL2 encaminha o `localhost`, então o plugin no Windows alcança o servidor dentro do WSL.

1. No WSL, instale o Node 22, se ainda não tiver:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
   source ~/.bashrc && nvm install 22
   ```
2. Rode o instalador a partir da pasta clonada:
   ```bash
   cd fig-bridge
   bash scripts/install.sh --with-compare
   ```
   - `--token` pede o token sem mostrar na tela (opcional).
   - `--no-skill` não instala as skills.
   - Se o Playwright reclamar de bibliotecas do sistema, rode `cd ~/.fig-bridge/tools && sudo npx playwright install-deps chromium`.
3. No **Figma Desktop (Windows)**: **Plugins → Development → Import plugin from manifest…** e cole o caminho que o instalador mostrou, do tipo:
   ```
   \\wsl.localhost\<distro>\home\<usuário>\.fig-bridge\plugin\manifest.json
   ```
   (Se rodar um cliente Figma dentro do Linux/WSL, use o caminho Linux que o instalador também imprime: `/home/<usuário>/.fig-bridge/plugin/manifest.json`.)
4. Se o plugin ficar em "Waiting for the server" mesmo com o Claude Code aberto, confira o arquivo `C:\Users\<usuário>\.wslconfig`:
   ```ini
   [wsl2]
   localhostForwarding=true
   ```
   Depois rode `wsl --shutdown` no PowerShell e abra o WSL de novo.

## C. Linux

1. Instale o Node 22 (mesmos comandos do cenário B) e rode o instalador:
   ```bash
   cd fig-bridge
   bash scripts/install.sh --with-compare
   ```
2. O [figma-linux-next](https://github.com/arximus88/figma-linux-next) é um cliente da comunidade, sem suporte do Figma; use por sua conta. Importe o manifest que o instalador imprime. No snap ele fica em `~/fig-bridge-plugin/manifest.json`, porque o snap não lê pastas ocultas como `~/.fig-bridge`; nos outros casos, em `~/.fig-bridge/plugin/manifest.json`.

Com o `figma-linux-next` no Linux (e Node.js 22+), você também pode abrir um link do Figma e iniciar o plugin automaticamente via CLI (`node ~/.fig-bridge/server/cli.mjs open <url> [--snapshot]`) ou pela tool `open_file` no Claude Code — veja [docs/open.md](../open.md) para requisitos, opções (`--restart`, `--dev-mode`), notas de segurança e dicas para WSL.

No macOS, o mesmo `install.sh` deve funcionar com o Figma Desktop (não testado no CI).

---

## Testar

1. No Figma, abra o arquivo e rode **Plugins → Development → fig-bridge**. A janela do plugin fica em "Waiting for the server" até o Claude Code abrir.
2. Abra o `claude` na pasta do projeto. A janela do plugin muda para **Connected to fig-bridge**.
3. Peça:
   > Use o fig-bridge: rode status, liste os frames da página atual e exporte o PNG do frame que eu selecionar.
4. Para implementar uma tela:
   > Implemente o frame <link do Figma com node-id> como componente React, seguindo a skill do fig-bridge, e valide com o measure.

As saídas vão para `figma-exports/` na pasta onde o Claude Code foi aberto. Coloque essa pasta no `.gitignore` do projeto.

## Snapshot do projeto

Para ter uma cópia local do arquivo numa pasta e consultar sem chamar o Figma de novo:

1. Com o plugin aberto no arquivo, peça no Claude Code, na raiz do projeto:
   > Faça o snapshot do Figma neste projeto.

   Ou rode no terminal, também na raiz do projeto:
   ```bash
   node ~/.fig-bridge/server/cli.mjs snapshot
   ```
   No Windows: `node $HOME\.fig-bridge\server\cli.mjs snapshot`.

   O CLI espera o plugin conectar por até 120 s (`snapshot.pluginWaitSec` no `config.json`). Se o plugin já estava aberto antes de uma atualização, feche e abra de novo.
2. O resultado fica em `.figma/<arquivo>/`, e o `INDEX.md` é a porta de entrada. Vem por tela, em `screens/`, os arquivos `screen.png`, `tree.txt` e `css.txt`, além de `tokens.md` (usados, definidos e paleta observada), `components.md` e `flows.md`. Quando o projeto é um repositório git, `.figma/` entra no `.gitignore` sozinha.
3. Quando o design mudar, rode de novo: só as telas alteradas são refeitas e as apagadas no Figma saem da pasta.

| Opção | Efeito |
| --- | --- |
| `--force` | Refaz tudo |
| `--pages "Protótipo,Fluxo"` | Só as páginas cujo nome contém um dos termos (substitui o padrão de páginas ignoradas) |
| `--skip <regex>` | Troca o padrão de páginas ignoradas |
| `--types <A,B>` | Tipos de nó tratados como tela (padrão `snapshot.screenTypes`, `FRAME,GROUP`) |
| `--scale 1` | PNGs menores (padrão 2x) |
| `--limit <n>` | Máximo de telas refeitas nesta execução (padrão: sem limite no CLI) |
| `--json` | Salva também o `node.json` de cada tela (grande; só para o measure) |
| `--icons` | Exporta os ícones usados para `icons/*.svg` (sem isso, o `components.md` lista o id para `export_svg`) |
| `--file <nome>` | Escolhe o arquivo quando o plugin está aberto em mais de um |

A tool `snapshot` do MCP refaz no máximo `snapshot.limit` telas por chamada (padrão 40); se o resumo indicar telas pendentes, chame de novo.

Por padrão ficam de fora os frames ocultos e as páginas cujo nome casa com o padrão `snapshot.skipPages` (capa, cover, thumbnail, descartado, archive, deprecated, lixeira, rascunho, draft, wireframe, bench, referência, inspiração, moodboard). Uma tela que falhar não interrompe as outras: ela aparece na lista de erros do `INDEX.md`.

Limitações: o plugin precisa estar aberto nesse arquivo (o Figma roda um plugin por vez); por padrão entram como telas apenas `FRAME` e `GROUP` no topo da página ou dentro de `SECTION`, além de `COMPONENT` e `INSTANCE` no topo ou dentro de `SECTION` cujo menor lado tenha ≥ `snapshot.componentMinSize` px (padrão 320; `0` desativa) — componentes/instâncias menores e `COMPONENT_SET` ficam de fora (use `--types`, `types` na tool MCP ou `snapshot.screenTypes` no `config.json` para incluí-los); a profundidade do CSS é limitada; ícones são detectados por tamanho; só ações de protótipo que navegam para um nó, voltam ou abrem uma URL viram fluxos.

## Configuração

As preferências ficam em `~/.fig-bridge/config.json` (Windows: `C:\Users\<usuário>\.fig-bridge\config.json`), e os segredos (`FIG_BRIDGE_SECRET` e `FIGMA_TOKEN`) ficam em `~/.fig-bridge/.env` (Windows: `C:\Users\<usuário>\.fig-bridge\.env`), criado a partir de [.env.example](../../.env.example). Valores ausentes usam o padrão, e variáveis de ambiente têm prioridade sobre os arquivos (veja a tabela completa em [docs/configuration.md](../configuration.md)). Para conferir os valores ativos e a origem de cada opção, rode `node ~/.fig-bridge/server/cli.mjs config`.

Depois de editar o `config.json` ou o `.env`, reinicie o Claude Code; após mudar `"port"` no `config.json` ou `FIG_BRIDGE_SECRET` no `.env`, rode o instalador de novo e reabra (ou reimporte, no caso da porta) o plugin no Figma.

## Token (opcional)

O token só liga `rest_export_png` e `rest_get_nodes`, para trabalhar sem o Figma aberto. Essas tools chamam `api.figma.com` com o seu token e contam no limite de requisições da REST API do Figma; as respostas ficam em cache (`restCacheHours` no `config.json`). Num erro 429 a chamada para e mostra o tempo de espera informado pelo Figma; nada é repetido automaticamente.

1. No Figma: seu nome (canto superior esquerdo) → **Settings → Security → Personal access tokens → Generate new token**.
2. Escopo: **File content: Read only**. Escolha uma expiração curta.
3. Rode o instalador de novo com `--token` (ou `-Token` no Windows) e cole o token quando pedir. Ele vai para `~/.fig-bridge/.env`, com leitura restrita ao seu usuário.

Para editar o token à mão, abra o `.env`. Nunca coloque `.env` ou `config.json` dentro de um repositório. O token é pessoal, fica só na sua máquina e só é usado pelas duas tools REST.

## Atualizar e desinstalar

- **Atualizar:** rode `git pull` e o instalador de novo. O `.env` e o `config.json` são mantidos. Feche e abra o plugin no Figma para ele pegar o código novo.
- **Desinstalar:**
  ```bash
  claude mcp remove fig-bridge -s user
  rm -rf ~/.fig-bridge ~/.claude/skills/fig-bridge ~/.claude/skills/figma-snapshot
  ```
  Se o instalador montou o plugin fora de `~/.fig-bridge` (snap ou `--plugin-dir`), apague essa pasta também, por exemplo `rm -rf ~/fig-bridge-plugin`. No Figma, remova o plugin em **Plugins → Manage plugins → Development**.

## Problemas comuns

| Sintoma | O que fazer |
| --- | --- |
| Plugin em "Waiting for the server" | Abra o `claude` (ele sobe o servidor) e confira `claude mcp list`. No WSL, veja o passo 4 do cenário B. |
| `status`: "no Figma file connected…" | Abra o arquivo no Figma Desktop, rode **Plugins → Development → fig-bridge** e mantenha a janela aberta. |
| Erro `401` (unauthorized) ou `FIG_BRIDGE_SECRET is not set` | Rode o instalador de novo, reinicie o Claude Code e feche e abra o plugin novamente no Figma. |
| Erro dizendo que há N arquivos conectados | Passe `file` com o nome do arquivo, ou feche o plugin nos outros. |
| "port … is used by another program" | Outro programa usa a porta. Libere-a, ou mude `"port"` em `~/.fig-bridge/config.json`, rode o instalador de novo e reimporte o plugin. |
| Plugin não pega código novo | Feche e abra o plugin. Se continuar, reimporte o manifest. |
| Plugin não aparece num arquivo só de leitura | Mude para o Dev Mode (assento Dev ou Full) e rode por lá. |
| Snapshot fica esperando o plugin | Abra (ou reabra) o plugin fig-bridge no arquivo dentro de `snapshot.pluginWaitSec` segundos (padrão 120). |
| `tree.txt` com `⚠ component set has errors in Figma` | O component set tem erro no próprio Figma (aviso amarelo ao selecioná-lo). A tela sai normal, só sem as props daquela instância. Corrija o componente no Figma. |
| `rest_*`: 429 | O limite de requisições da REST API foi atingido. O erro diz quando tentar de novo; espere até lá. |
