import HomeScreen from "../ui/HomeScreen.js";
import ClassSelectionScreen from "../ui/ClassSelectionScreen.js";
import HudScreen from "../ui/HudScreen.js";
import LoginScreen from "../ui/LoginScreen.js";

import Loader from "./Loader.js";
import AuthService from "../services/AuthService.js";
import SaveService from "../services/SaveService.js";
import PresenceService from "../services/PresenceService.js";
import SessionConflictModal from "../ui/components/modals/SessionConflictModal.js";

const AUTO_SAVE_INTERVAL_MS = 60 * 60 * 1000; // 1h

export default class Game {

    constructor() {

        this.player = null;

        this.sessionConflictModal = new SessionConflictModal();

        this.loginScreen = new LoginScreen(this);

        this.homeScreen = new HomeScreen(this);

        this.classSelectionScreen = new ClassSelectionScreen(this);

        this.hudScreen = new HudScreen(this);

    }

    async start() {

        // Guardado na instância pra enterWithAccount() poder esconder a
        // tela de loading mais cedo, se precisar mostrar o modal de
        // conflito de sessão (ver comentário lá embaixo).
        this.loader = new Loader(this);

        // Carrega os assets e verifica a sessão do Firebase em
        // paralelo — assim, quando a tela de loading some, o destino
        // certo (login/home/hud) já está decidido e visível por trás,
        // sem piscar a tela de login por um instante antes de corrigir.
        const [, user] = await Promise.all([
            this.loader.load(),
            this.waitForAuthState()
        ]);

        if (user) {
            await this.enterWithAccount(user);
        } else {
            this.showScreen("login");
        }

        await this.loader.hide();

        this.startAutoSave();

    }

    // Salva sozinho de hora em hora (local + nuvem + ranking), além dos
    // saves que já acontecem em momentos-chave — cobre quem fica muito
    // tempo jogando sem clicar em "Salvar".
    startAutoSave() {

        clearInterval(this.autoSaveTimer);

        this.autoSaveTimer = setInterval(() => {

            if (!this.player) return;

            // No PVP a vida do personagem é alterada só durante a
            // animação da luta e restaurada no fim — salvar nesse meio
            // gravaria a vida "de mentira".
            if (this.hudScreen.inPvpCombat) return;

            SaveService.autoSave(this.player);

        }, AUTO_SAVE_INTERVAL_MS);

    }

    // Só a primeira notificação do Firebase Auth interessa aqui — ela
    // já vem com a sessão persistida (se tiver) sem precisar de
    // nenhuma outra chamada de rede.
    waitForAuthState() {

        return new Promise(resolve => {

            const unsubscribe = AuthService.onAuthStateChanged(user => {
                unsubscribe();
                resolve(user);
            });

        });

    }

    // Chamado tanto no boot (sessão já logada — inclusive uma 2ª aba da
    // MESMA conta, já que a sessão do Firebase Auth persiste sozinha)
    // quanto logo após um login/cadastro bem-sucedido em LoginScreen:
    // carrega a conta e abre a Home, onde o jogador escolhe "Continuar"
    // (um dos personagens) ou "Novo Jogo".
    //
    // Antes de qualquer coisa, reivindica a sessão única da conta — igual
    // ao WhatsApp Web: se já tem outra aba/dispositivo ativo, pergunta se
    // quer desconectar a sessão anterior e continuar aqui; a aba antiga
    // percebe sozinha (watchForTakeover) e se desconecta na hora.
    async enterWithAccount(user) {

        const { claimed } = await PresenceService.claim(user.uid);

        if (!claimed) {

            // Esconde a tela de loading ANTES do modal — senão ele fica
            // esperando um clique atrás da tela de "Carregando...", que
            // só some depois que enterWithAccount() termina (e ela não
            // termina até alguém responder o modal). Chamar hide() de
            // novo no fim de start() não tem problema, é idempotente.
            await this.loader?.hide();

            const confirmed = await this.sessionConflictModal.show();

            if (!confirmed) {
                await AuthService.signOut();
                this.showScreen("login");
                return;
            }

            await PresenceService.forceClaim(user.uid);

        }

        PresenceService.watchForTakeover(user.uid, () => this.handleRemoteTakeover());

        const cloudContainer = await SaveService.loadFromCloud(user.uid);
        const localContainer = SaveService.loadFromLocalStorage();

        // save()/autoSave() gravam na nuvem em segundo plano, sem esperar
        // terminar — se a aba fechar ou recarregar logo depois de uma ação
        // (ex: investir num talento), essa gravação pode não ter chegado
        // na nuvem ainda. Sem essa comparação, entrar de novo confiaria
        // cegamente na nuvem (mais velha) e apagaria do localStorage o
        // progresso mais recente que já estava correto nesta máquina.
        const localIsNewer = localContainer
            && (!cloudContainer || (localContainer.savedAt ?? 0) > (cloudContainer.savedAt ?? 0));

        const container = localIsNewer ? localContainer : cloudContainer;

        await SaveService.loadMaxSlots(user.uid);
        SaveService.useContainer(container);

        if (localIsNewer) {
            // Reenvia pra nuvem o que só existia localmente. A gravação da
            // aba ANTERIOR (antes do reload) pode chegar na nuvem depois do
            // loadFromCloud acima, com um savedAt até o do localStorage —
            // sem subir o cloudStamp até lá, esse reenvio (e todo save
            // seguinte desta sessão) seria recusado como "versão mais nova
            // gravada em outro lugar", mesmo sendo o mesmo progresso que
            // já está aqui no localStorage.
            SaveService.cloudStamp = Math.max(SaveService.cloudStamp ?? 0, localContainer.savedAt ?? 0);
            SaveService.saveToCloud(user.uid, container);
        }

        // Sempre abre a Home: com personagem, o jogador escolhe em
        // "Continuar" qual deles jogar (a conta tem mais de um slot);
        // sem personagem, cria em "Novo Jogo". O persist() grava a conta
        // no localStorage, que é o que libera o botão Continuar.
        if (container && SaveService.hasCharacter(container, container.activeSlot)) {
            SaveService.persist(container);
        }

        this.showScreen("home");

    }

    // Esta aba foi desconectada porque outra (mais nova) assumiu a
    // conta — equivalente ao "conectado em outro lugar" do WhatsApp Web.
    // NÃO grava nada: o progresso da sessão nova é o que vale, e um save
    // daqui (com o estado antigo desta aba) sobrescreveria esse progresso.
    async handleRemoteTakeover() {

        PresenceService.forgetLocalSession();

        await AuthService.signOut();

        this.player = null;

        this.showScreen("login");
        this.loginScreen.showError("Sua conta foi aberta em outro lugar — esta sessão foi desconectada.");

    }

    showScreen(screen) {

        // O painel do chat vive no body, fora do #hud-screen — sem isso
        // ficaria aberto por cima da Home/Login depois de sair do jogo.
        if (screen !== "hud") this.hudScreen.chatHUD.shutdown();
        if (screen !== "hud") this.hudScreen.raidView.stopInviteListener();
        // Escuta ao vivo do Correio (ver MailModal.watchPending) — sem
        // isso o listener do Firestore ficava ligado pra sempre depois
        // de sair da conta.
        if (screen !== "hud") this.hudScreen.mailModal.stopWatchingPending();
        // Alto Falante (ver SpeakerBanner.js) — mesmo motivo do Correio
        // acima: sem isso o listener do Realtime Database ficava ligado
        // pra sempre depois de sair da conta.
        if (screen !== "hud") this.hudScreen.speakerBanner.stop();

        document.getElementById("login-screen").classList.add("hidden");
        document.getElementById("home-screen").classList.add("hidden");
        document.getElementById("class-selection-screen").classList.add("hidden");
        document.getElementById("hud-screen").classList.add("hidden");

        switch (screen) {

            case "login":
                this.loginScreen.show();
                break;

            case "home":
                this.homeScreen.show();
                break;

            case "class":
                this.classSelectionScreen.show();
                break;

            case "hud":
                this.hudScreen.show();
                break;

        }

    }

}