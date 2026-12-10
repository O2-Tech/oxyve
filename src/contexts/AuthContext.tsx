import { createContext, useCallback, useContext, useEffect, useRef, useState, ReactNode } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { bootstrapUser } from '@/hooks/useBootstrap';
import { removeDevicePushSubscription } from '@/hooks/usePushNotifications';
import { clearRuntimeCaches } from '@/lib/pwaCache';

// Sprint 1 — GAP-G021/G022: campos bancários + CPF/CNPJ adicionados ao profile.
// Os types gerados pelo Supabase ainda não incluem essas colunas (regen
// pendente — Aria-6). Mantemos opcionais para tolerar a defasagem temporária.
export type PixKeyType = 'cpf' | 'cnpj' | 'email' | 'phone' | 'random';

interface Profile {
  id: string;
  org_id: string | null;
  full_name: string | null;
  avatar_url: string | null;
  currency: string | null;
  bank_name?: string | null;
  bank_branch?: string | null;
  bank_account?: string | null;
  pix_key?: string | null;
  pix_key_type?: PixKeyType | null;
  cpf_cnpj?: string | null;
  /** Área da pessoa: o tipo de despesa mostra só as categorias dela e as gerais. */
  sector?: string | null;
}

interface UserRole {
  role: 'employee' | 'manager' | 'admin';
}

interface AuthContextType {
  user: User | null;
  session: Session | null;
  profile: Profile | null;
  roles: UserRole[];
  isLoading: boolean;
  isBootstrapping: boolean;
  isAdmin: boolean;
  isManager: boolean;
  bootstrapError: string | null;
  signInWithGoogle: () => Promise<{ error: Error | null }>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  retryBootstrap: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [roles, setRoles] = useState<UserRole[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isBootstrapping, setIsBootstrapping] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  // Guarda contra duplicate bootstrap por usuário (B3 / Aria-1).
  const bootstrappedUserId = useRef<string | null>(null);

  const fetchProfile = useCallback(async (userId: string) => {
    try {
      const { data: profileData, error: profileError } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .single();

      if (profileError && profileError.code !== 'PGRST116') {
        // PGRST116 = no rows. Outros erros, log silencioso (B14).
        console.warn('fetchProfile error:', profileError);
      }
      if (profileData) {
        // Cast por causa de Sprint 1: novas colunas (bank_*, cpf_cnpj,
        // pix_key*) ainda não estão nos types gerados (Aria-6 pendente).
        // No runtime, select('*') já as traz quando a migration aplicar.
        setProfile(profileData as unknown as Profile);
      }

      const { data: rolesData, error: rolesError } = await supabase
        .from('user_roles')
        .select('role')
        .eq('user_id', userId);

      if (rolesError) {
        console.warn('fetchProfile roles error:', rolesError);
      }
      if (rolesData) {
        setRoles(rolesData as UserRole[]);
      }
    } catch (err) {
      // Log silencioso, evita derrubar UI por erro de rede transitório.
      console.warn('fetchProfile exception:', err);
    }
  }, []);

  const runBootstrap = useCallback(
    async (userId: string) => {
      if (bootstrappedUserId.current === userId) {
        return;
      }
      bootstrappedUserId.current = userId;
      setIsBootstrapping(true);
      setBootstrapError(null);
      try {
        const { data: existingProfile } = await supabase
          .from('profiles')
          .select('id')
          .eq('id', userId)
          .maybeSingle();

        if (!existingProfile) {
          // Rede de segurança: handle_new_user já cria o profile de quem é
          // da O2 no INSERT em auth.users, então isto só roda se ele falhar.
          await bootstrapUser(null);
        }

        await fetchProfile(userId);
      } catch (error) {
        // Resetar guard para permitir retry.
        bootstrappedUserId.current = null;
        const message = error instanceof Error ? error.message : 'Erro ao inicializar conta.';
        // Mensagens amigáveis para erros conhecidos do RPC bootstrap_user.
        let friendly = message;
        if (message.includes('invite_required')) {
          friendly = 'Convite necessário ou expirado. Solicite um novo convite ao seu administrador.';
        } else if (message.includes('email_not_confirmed')) {
          friendly = 'Confirme seu email antes de continuar.';
        } else if (message.includes('not_authenticated')) {
          friendly = 'Sessão expirada. Faça login novamente.';
        }
        console.error('Bootstrap error:', error);
        setBootstrapError(friendly);
      } finally {
        setIsBootstrapping(false);
      }
    },
    [fetchProfile]
  );

  const refreshProfile = useCallback(async () => {
    if (user) {
      await fetchProfile(user.id);
    }
  }, [user, fetchProfile]);

  const retryBootstrap = useCallback(async () => {
    // Para retry "limpo": deslogar e voltar à tela de login.
    setBootstrapError(null);
    bootstrappedUserId.current = null;
    await supabase.auth.signOut();
  }, []);

  useEffect(() => {
    // Confiar APENAS em onAuthStateChange — o evento INITIAL_SESSION cobre
    // sessões existentes (B2/B3/Aria-1).
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setUser(nextSession?.user ?? null);

      if (nextSession?.user) {
        // Defer (setTimeout 0) evita reentrância dentro do handler do auth.
        setTimeout(() => {
          void runBootstrap(nextSession.user.id);
        }, 0);
      } else {
        bootstrappedUserId.current = null;
        setProfile(null);
        setRoles([]);
        setBootstrapError(null);
      }

      setIsLoading(false);
    });

    return () => subscription.unsubscribe();
  }, [runBootstrap]);

  const signInWithGoogle = async () => {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        // Volta para /login: com sessão, o PublicRoute segue para o dashboard;
        // se o Auth recusou (e-mail fora da O2), o Login mostra o motivo.
        redirectTo: `${window.location.origin}/login`,
        // `hd` só filtra as contas que o Google oferece — é conveniência. Quem
        // barra de fato é o hook hook_restringe_dominio no Supabase Auth.
        queryParams: { hd: 'o2inc.com.br', prompt: 'select_account' },
      },
    });
    return { error };
  };

  const signOut = async () => {
    bootstrappedUserId.current = null;
    // Antes do signOut: apagar a linha de push exige a sessão (RLS). Sem isso o
    // aparelho segue recebendo notificações de quem saiu.
    try {
      await removeDevicePushSubscription();
    } catch (err) {
      console.warn('signOut: limpeza do push falhou', err);
    }
    await supabase.auth.signOut();
    setProfile(null);
    setRoles([]);
    setBootstrapError(null);
    // Dados do usuário que saiu não podem aparecer para o próximo do aparelho:
    // nem no cache do React Query nem no Cache Storage do service worker.
    queryClient.clear();
    try {
      await clearRuntimeCaches();
    } catch (err) {
      console.warn('signOut: limpeza do cache falhou', err);
    }
  };

  const isAdmin = roles.some((r) => r.role === 'admin');
  const isManager = roles.some((r) => r.role === 'manager' || r.role === 'admin');

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        profile,
        roles,
        isLoading,
        isBootstrapping,
        isAdmin,
        isManager,
        bootstrapError,
        signInWithGoogle,
        signOut,
        refreshProfile,
        retryBootstrap,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
