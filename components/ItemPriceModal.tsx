import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/AuthContext';
import type { OrderAdminUser, OrderItem } from '@/types';

const currency = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

interface ItemPriceModalProps {
  visible: boolean;
  item: OrderItem | null;
  tenantId?: number | null;
  isSubmitting?: boolean;
  apiError?: string;
  onConfirm: (data: {
    itemId: string;
    total: number;
    unitPrice: number;
    adminPassword?: string;
    adminUserId?: number;
  }) => void;
  onCancel: () => void;
}

export function ItemPriceModal({
  visible,
  item,
  tenantId,
  isSubmitting = false,
  apiError = '',
  onConfirm,
  onCancel,
}: ItemPriceModalProps) {
  const { user: currentUser } = useAuth();
  const [totalStr, setTotalStr] = useState('');
  const [unitStr, setUnitStr] = useState('');
  const [showAuthBox, setShowAuthBox] = useState(false);
  const [selectedAdminId, setSelectedAdminId] = useState<number | null>(null);
  const [adminPassword, setAdminPassword] = useState('');
  const [adminPickerOpen, setAdminPickerOpen] = useState(false);
  const [localError, setLocalError] = useState('');

  const qty = item?.quantity ?? 1;
  const isService = item?.type === 'service';
  const isManagerOrAdmin = ['owner', 'manager', 'admin'].includes(
    String(currentUser?.role || '').toLowerCase()
  );
  const requiresManagerAuth = !isService && !isManagerOrAdmin;
  const canEditFields = !requiresManagerAuth || showAuthBox;

  const { data: administradores = [], isLoading: loadingAdmins } = useQuery<OrderAdminUser[]>({
    queryKey: ['administradores', tenantId],
    queryFn: () => api.getAdministradores(tenantId),
    enabled: visible && requiresManagerAuth,
  });

  useEffect(() => {
    if (visible && item) {
      const initialTotal = item.total ?? (item.unitPrice * qty);
      const initialUnit = item.unitPrice ?? (qty > 0 ? initialTotal / qty : 0);
      setTotalStr(initialTotal.toFixed(2).replace('.', ','));
      setUnitStr(initialUnit.toFixed(2).replace('.', ','));
      setShowAuthBox(false);
      setAdminPassword('');
      setAdminPickerOpen(false);
      setLocalError('');
      if (administradores.length > 0) {
        setSelectedAdminId(administradores[0].id);
      } else {
        setSelectedAdminId(null);
      }
    }
  }, [visible, item, qty]);

  useEffect(() => {
    if (visible && requiresManagerAuth && !selectedAdminId && administradores.length > 0) {
      setSelectedAdminId(administradores[0].id);
    }
  }, [administradores, visible, requiresManagerAuth, selectedAdminId]);

  function parseVal(text: string): number {
    const clean = text.replace(/[^\d,\.]/g, '').replace(',', '.');
    const n = parseFloat(clean);
    return isNaN(n) ? 0 : n;
  }

  function handleTotalChange(text: string) {
    setTotalStr(text);
    const total = parseVal(text);
    const unit = qty > 0 ? total / qty : total;
    setUnitStr(unit.toFixed(2).replace('.', ','));
  }

  function handleUnitChange(text: string) {
    setUnitStr(text);
    const unit = parseVal(text);
    const total = unit * qty;
    setTotalStr(total.toFixed(2).replace('.', ','));
  }

  function handleResetOriginal() {
    if (!item) return;
    const initialUnit = item.unitPrice ?? 0;
    const initialTotal = initialUnit * qty;
    setTotalStr(initialTotal.toFixed(2).replace('.', ','));
    setUnitStr(initialUnit.toFixed(2).replace('.', ','));
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }

  function handleConfirm() {
    if (!item || isSubmitting) return;
    setLocalError('');
    const total = parseVal(totalStr);
    const unitPrice = qty > 0 ? total / qty : total;

    if (requiresManagerAuth) {
      if (!showAuthBox) {
        setLocalError('Libere a alteração com a senha de Gerente ou Administrador.');
        return;
      }
      if (!adminPassword.trim()) {
        setLocalError('Informe a senha do Gerente ou Administrador para salvar o novo preço.');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        return;
      }
    }

    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    onConfirm({
      itemId: item.id,
      total: Number(total.toFixed(2)),
      unitPrice: Number(unitPrice.toFixed(4)),
      ...(requiresManagerAuth
        ? {
            adminPassword: adminPassword.trim(),
            adminUserId: selectedAdminId ?? undefined,
          }
        : {}),
    });
  }

  const currentTotal = parseVal(totalStr);
  const selectedAdmin = administradores.find((a) => a.id === selectedAdminId);
  const displayError = localError || apiError;
  const isValid =
    currentTotal >= 0 &&
    !isSubmitting &&
    (!requiresManagerAuth || (showAuthBox && adminPassword.trim().length > 0));

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onCancel}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        className="flex-1 bg-black/75 items-center justify-center px-4"
      >
        <View className="bg-white dark:bg-slate-900 rounded-3xl w-full max-w-sm p-5 shadow-2xl border border-gray-100 dark:border-slate-800 max-h-[90%]">
          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          
          {/* Header */}
          <View className="items-center mb-3">
            <View className="w-10 h-10 rounded-2xl bg-amber-500/15 items-center justify-center mb-2 border border-amber-500/20">
              <Text style={{ fontSize: 20 }}>💰</Text>
            </View>
            <Text className="text-lg font-black text-gray-900 dark:text-white text-center">
              {isService ? 'Editar Total do Serviço' : 'Editar Total da Peça'}
            </Text>
            {item && (
              <Text
                className="text-xs text-gray-500 dark:text-slate-400 text-center mt-1 font-medium px-2"
                numberOfLines={2}
              >
                {item.code ? `[${item.code}] ` : ''}{item.description}
              </Text>
            )}
          </View>

          {/* Badge de Quantidade */}
          <View className="flex-row items-center justify-center gap-2 mb-4">
            <View className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
              <Text className="text-xs font-bold text-slate-700 dark:text-slate-300">
                Quantidade: <Text className="text-amber-600 dark:text-amber-400 font-extrabold">{qty} {qty === 1 ? 'unidade' : 'unidades'}</Text>
              </Text>
            </View>
          </View>

          {/* Input Principal: Valor Total */}
          <View className="mb-3">
            <View className="flex-row items-center justify-between mb-1.5 px-1">
              <Text className="text-xs font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                Valor Total da Peça (R$)
              </Text>
              <Text className="text-[10px] text-gray-400 dark:text-slate-500 font-medium">
                Cobrado nesta OS
              </Text>
            </View>
            <View className="relative">
              <TextInput
                value={totalStr}
                onChangeText={handleTotalChange}
                editable={canEditFields}
                keyboardType="decimal-pad"
                placeholder="0,00"
                placeholderTextColor="#9ca3af"
                selectTextOnFocus={canEditFields}
                className={`text-center text-3xl font-black rounded-2xl py-3 px-4 shadow-sm border ${
                  canEditFields
                    ? 'text-gray-900 dark:text-white bg-gray-50 dark:bg-slate-800/90 border-amber-500/40 focus:border-amber-500'
                    : 'text-gray-400 dark:text-slate-500 bg-gray-100 dark:bg-slate-800/40 border-gray-200 dark:border-slate-700'
                }`}
              />
            </View>
          </View>

          {/* Input Secundário: Valor Unitário correspondente */}
          <View className="mb-4 bg-slate-50 dark:bg-slate-800/50 p-3 rounded-2xl border border-slate-100 dark:border-slate-800">
            <View className="flex-row items-center justify-between mb-1">
              <Text className="text-[11px] font-semibold text-gray-500 dark:text-slate-400">
                Valor Unitário (por unidade):
              </Text>
              {canEditFields && (
                <TouchableOpacity onPress={handleResetOriginal} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                  <Text className="text-[11px] font-bold text-blue-600 dark:text-blue-400">
                    Restaurar Original
                  </Text>
                </TouchableOpacity>
              )}
            </View>
            <View className="flex-row items-center gap-2">
              <Text className="text-sm font-bold text-gray-400 dark:text-slate-500">R$</Text>
              <TextInput
                value={unitStr}
                onChangeText={handleUnitChange}
                editable={canEditFields}
                keyboardType="decimal-pad"
                placeholder="0,00"
                placeholderTextColor="#9ca3af"
                selectTextOnFocus={canEditFields}
                className={`flex-1 text-base font-bold rounded-xl py-1.5 px-3 border ${
                  canEditFields
                    ? 'text-gray-800 dark:text-slate-200 bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-700'
                    : 'text-gray-400 dark:text-slate-500 bg-gray-100 dark:bg-slate-800/40 border-gray-200 dark:border-slate-700'
                }`}
              />
            </View>
          </View>

          {/* Trava de Segurança para Perfis de Venda / Operador em Peças */}
          {requiresManagerAuth && (
            <View className="mb-4 rounded-2xl border border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/30 p-3.5">
              <View className="flex-row items-center justify-between mb-1.5">
                <Text className="text-xs font-extrabold text-red-700 dark:text-red-300">
                  🔒 Valor de Peça Bloqueado
                </Text>
              </View>
              <Text className="text-[11px] text-red-600/90 dark:text-red-300/80 mb-2.5 leading-4">
                Este perfil não possui permissão para alterar o preço de peças livremente. Solicite a senha de um Gerente ou Administrador.
              </Text>

              {!showAuthBox ? (
                <TouchableOpacity
                  onPress={() => {
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    setShowAuthBox(true);
                  }}
                  activeOpacity={0.8}
                  className="py-2.5 px-3 rounded-xl bg-red-600 dark:bg-red-700 items-center"
                >
                  <Text className="text-xs font-bold text-white">
                    🔓 Liberar com Senha de Gerente / Admin
                  </Text>
                </TouchableOpacity>
              ) : (
                <View className="space-y-2.5">
                  <View>
                    <Text className="text-[11px] font-bold text-gray-600 dark:text-slate-300 mb-1">
                      Gerente / Administrador:
                    </Text>
                    {loadingAdmins ? (
                      <View className="py-2 items-center">
                        <ActivityIndicator size="small" color="#f59e0b" />
                      </View>
                    ) : (
                      <>
                        <TouchableOpacity
                          onPress={() => setAdminPickerOpen((o) => !o)}
                          className="flex-row items-center justify-between bg-white dark:bg-slate-900 border border-gray-300 dark:border-slate-700 rounded-xl px-3 py-2"
                        >
                          <Text className="text-xs font-semibold text-gray-800 dark:text-slate-200 flex-1" numberOfLines={1}>
                            {selectedAdmin ? `${selectedAdmin.nome} (${selectedAdmin.roleLabel})` : 'Selecionar Gerente/Admin'}
                          </Text>
                          <Text className="text-xs text-gray-400 ml-2">{adminPickerOpen ? '▲' : '▼'}</Text>
                        </TouchableOpacity>

                        {adminPickerOpen && administradores.length > 0 && (
                          <View className="mt-1 bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-xl overflow-hidden">
                            {administradores.map((adm) => (
                              <TouchableOpacity
                                key={adm.id}
                                onPress={() => {
                                  setSelectedAdminId(adm.id);
                                  setAdminPickerOpen(false);
                                }}
                                className={`px-3 py-2 border-b border-gray-100 dark:border-slate-800 ${
                                  adm.id === selectedAdminId ? 'bg-amber-50 dark:bg-amber-950/40' : ''
                                }`}
                              >
                                <Text className="text-xs font-bold text-gray-800 dark:text-slate-200">
                                  {adm.nome}
                                </Text>
                                <Text className="text-[10px] text-gray-500 dark:text-slate-400">
                                  {adm.roleLabel}
                                </Text>
                              </TouchableOpacity>
                            ))}
                          </View>
                        )}
                      </>
                    )}
                  </View>

                  <View className="mt-2">
                    <Text className="text-[11px] font-bold text-gray-600 dark:text-slate-300 mb-1">
                      Senha do Gerente / Administrador:
                    </Text>
                    <TextInput
                      value={adminPassword}
                      onChangeText={(t) => {
                        setAdminPassword(t);
                        setLocalError('');
                      }}
                      secureTextEntry
                      autoCapitalize="none"
                      placeholder="Digite a senha para liberar"
                      placeholderTextColor="#9ca3af"
                      className="text-sm font-semibold text-gray-900 dark:text-white bg-white dark:bg-slate-900 border border-gray-300 dark:border-slate-700 rounded-xl py-2 px-3"
                    />
                  </View>
                </View>
              )}
            </View>
          )}

          {displayError ? (
            <View className="mb-3 bg-red-100 dark:bg-red-950/60 border border-red-300 dark:border-red-800 rounded-xl px-3 py-2">
              <Text className="text-xs font-semibold text-red-700 dark:text-red-300 text-center">
                {displayError}
              </Text>
            </View>
          ) : null}

          {/* Botões de Ação */}
          <View className="space-y-2">
            <TouchableOpacity
              onPress={handleConfirm}
              disabled={!isValid}
              activeOpacity={0.8}
              className={`py-3.5 rounded-2xl items-center shadow-md ${
                isValid
                  ? 'bg-amber-600 dark:bg-amber-500'
                  : 'bg-gray-200 dark:bg-slate-800'
              }`}
            >
              <Text
                className={`text-sm font-bold ${
                  isValid ? 'text-white' : 'text-gray-400 dark:text-slate-600'
                }`}
              >
                {isSubmitting ? 'Validando…' : `Salvar Novo Total (${currency(currentTotal)})`}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={onCancel}
              disabled={isSubmitting}
              activeOpacity={0.7}
              className="mt-2 py-2.5 rounded-2xl border border-gray-200 dark:border-slate-700 items-center"
            >
              <Text className="text-xs font-semibold text-gray-600 dark:text-slate-400">
                Cancelar
              </Text>
            </TouchableOpacity>
          </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
