# Correio

App para Mac e Linux que mostra o SAPO Mail como um cliente de correio clássico, sem IMAP nem POP3.
Projeto pessoal, sem ligação ao SAPO.

Faz os mesmos pedidos que o webmail em `mail.sapo.pt` faz: listar, abrir, procurar, escrever, responder, reencaminhar, apagar, marcar spam e marcar como lida.

## Instalar no Linux (Ubuntu, Debian, Mint, 64 bits)

1. Crie o `.deb` com `npm run dist:linux` (ver [Desenvolver](#desenvolver)).
2. `sudo apt install ./correio_<versão>_amd64.deb`, e o mesmo para atualizar. Para remover: `sudo apt remove correio`.
3. Abra o Correio no menu das aplicações.

Em Linux os atalhos usam Ctrl em vez de ⌘ (⇧⌘R é Ctrl+Shift+R), Delete apaga e Ctrl+U marca como lida ou não lida.
Fechar a janela deixa a app a verificar o correio: volte a abri-la no menu das aplicações, ou saia com Ctrl+Q.
A sessão e a palavra-passe ficam cifradas com o porta-chaves do sistema (GNOME Keyring ou KWallet); sem ele não se guardam.
Os dados ficam em `~/.config/Correio`.

## Instalar no Mac

1. Crie o `Correio-arm64.zip` (ver [Desenvolver](#desenvolver); a app construída não está no repositório), descomprima-o e arraste `Correio.app` para Aplicações.
2. Na primeira vez o macOS bloqueia a app, porque não foi verificada pela Apple. Vá a Definições do Sistema →
   Privacidade e Segurança e carregue em "Abrir mesmo assim".
3. Entre na sua conta na janela do SAPO.

Para atualizar: saia do Correio (⌘Q) e substitua a app em Aplicações. A sessão e as mensagens guardadas mantêm-se.

Em Definições (⌘,) escolhe-se de quantos em quantos minutos a app vai buscar mensagens, se avisa das novas e se abre ao iniciar o Mac.
Também se pode guardar o utilizador e a palavra-passe, para a app entrar sozinha quando a sessão do SAPO terminar.

## O que faz

| Na app | No webmail |
| --- | --- |
| Nova mensagem (⌘N) | Envia pelo webmail, com assinatura e anexos (até 20 MB). A cópia fica nos Enviados, como no webmail |
| Responder (⌘R), Responder a todos (⇧⌘R) | O webmail prepara destinatários, assunto e citação; a resposta fica na mesma conversa |
| Reencaminhar (⇧⌘F) | Segue com a mensagem original e os anexos dela, que se podem retirar um a um |
| Apagar (⌫) | Move para o Lixo. No Lixo e no Spam apaga de vez, com confirmação |
| Anular (⌘Z, ou o botão no aviso) | Devolve à pasta a mensagem apagada ou marcada como spam |
| Repor na Caixa de Entrada, no Lixo | Move a mensagem para a Caixa de Entrada |
| Spam (⇧⌘J) | Marca como spam. Na pasta Spam, devolve à Caixa de Entrada |
| Abrir uma mensagem | Marca como lida ao fim de um segundo |
| Lida / não lida (⇧⌘U) | Igual |
| Guardar anexos (⌘S) | Descarrega do webmail para a pasta que escolher |
| Guardar rascunho e fechar (⌘S, ao escrever) | Guarda nos Rascunhos |
| Abrir no webmail (⌘O) | Janela do webmail. Nos Rascunhos chama-se "Continuar no webmail" |

- Verifica o correio de 2 em 2 minutos, ou no intervalo escolhido em Definições, mesmo com a janela fechada.
- Um envio nunca é repetido sozinho. Se a ligação cair a meio, a app procura a mensagem nos Enviados; se não a encontrar, avisa e pergunta antes de repetir.
- Se a mensagem original mudar de pasta antes do envio, uma resposta segue na mesma; um reencaminhamento com anexos é recusado com um aviso, para não seguir sem eles.
- Ao fechar uma mensagem por enviar, pode guardá-la nos Rascunhos do webmail. Se a app ou o Mac forem abaixo, o que estava a escrever volta a abrir.
- Teclado: ↑ ↓ e ⇧↑ ⇧↓ na lista, ⌘A seleciona as mensagens carregadas, Espaço rola a mensagem, ↓ na pesquisa salta para os resultados.
- Duplo clique ou Enter abre a mensagem em janela própria. O botão direito tem os comandos da mensagem.
- Visualização: aumentar (⌘+), diminuir (⌘−) e tamanho original (⌘0).
- Apagar de vez não se anula, e limpa o que havia para anular.
- Depois de apagar ou marcar spam, volta a ler a pasta. Se o webmail não o fez, a mensagem reaparece com um aviso.
- Botão **Mais recentes / Mais antigas**: ordem por data, por pasta. Normalmente não muda a ordem do webmail; se lá a pasta
  estiver ordenada por assunto ou remetente, passa a estar por data.
- Pesquisa na pasta aberta inteira, feita pelo webmail: **Texto** (assunto, corpo e endereços) ou **De / Para** (remetente e destinatários).
- As imagens remotas só carregam quando carregar em "Mostrar imagens". As imagens embutidas no texto aparecem se o webmail as der; se não, há um aviso.

## Privacidade

- A palavra-passe é escrita na página do SAPO e só fica guardada se a puser em Definições. Fica então em `acesso.bin`, na pasta
  indicada abaixo, cifrada com uma chave que está no Porta-chaves do macOS. Só é escrita em `https://login.sapo.pt`.
- Se o SAPO recusar os dados guardados, ou pedir um código ou uma imagem, a app não insiste e avisa.
- Os dados guardados apagam-se com "Esquecer", nas Definições, ou ao terminar a sessão.
- O que está a escrever tem uma cópia temporária em `por-enviar`, cifrada da mesma forma. Apaga-se ao enviar, guardar ou fechar.
- As mensagens lidas ficam em `~/Library/Application Support/Correio`. Menu Correio → Terminar sessão do SAPO remove-as.
- Ajuda → Mostrar registo de diagnóstico: só contém pedidos, tempos e erros, nunca o conteúdo das mensagens.

## Desenvolver

```bash
npm install
npm start          # abre a app
npm test           # testes do cliente e da sincronização
npm run e2e        # percursos completos contra um servidor de teste (precisa do Playwright)
npm run dist       # cria dist/Correio-<arquitetura>.zip (npm run dist x64 para Intel)
npm run dist:linux # cria dist/correio_<versão>_amd64.deb (precisa do dpkg-deb)
```

O SAPO não publica esta API. Se mudar o webmail, o ficheiro a ajustar é `src/sapo-client.js`.
