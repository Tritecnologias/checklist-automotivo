import { useState, useMemo, useRef, useEffect, useCallback } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api, oficinaApi } from '../lib/api'
import StatusBadge from '../components/StatusBadge'
import type { Order, OrderStatus, Mecanico } from '../types'
import { useAuth } from '../contexts/AuthContext'
import { Wrench, ChevronLeft, ChevronRight, ArrowLeftRight, Trash2 } from 'lucide-react'
import { lookupCep, formatCep } from '../lib/cep'

const currency = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString('pt-BR', {
    day: '2-digit', month: '2-digit', year: '2-digit',
    hour: '2-digit', minute: '2-digit',
  })

type StatusFilter = 'all' | 'quote' | 'open' | 'in_progress' | 'closed'

const STATUS_TABS: { key: StatusFilter; label: string }[] = [
  { key: 'all',         label: 'Todas' },
  { key: 'quote',       label: 'Orçamentos' },
  { key: 'open',        label: 'Abertas' },
  { key: 'in_progress', label: 'Em andamento' },
  { key: 'closed',      label: 'Encerradas' },
]

export default function Orders() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { user, currentTenant } = useAuth()
  const tid = currentTenant?.id ?? null
  const canDeleteOrder = user?.role === 'owner' || user?.role === 'manager'
  const [orderToDelete, setOrderToDelete] = useState<Order | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const [search, setSearch]       = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [statusFilter, setStatus] = useState<StatusFilter>('all')
  const [mecanicoFilter, setMecanicoFilter] = useState<string>('all')

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  // Controle de rolagem horizontal, scroll da rodinha do mouse e barra flutuante
  const tableContainerRef = useRef<HTMLDivElement>(null)
  const theadRef = useRef<HTMLTableSectionElement>(null)
  const floatingScrollRef = useRef<HTMLDivElement>(null)
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)
  const [hasOverflow, setHasOverflow] = useState(false)
  const [tableScrollWidth, setTableScrollWidth] = useState(1200)
  const [isDragging, setIsDragging] = useState(false)
  const isDraggingRef = useRef(false)
  const dragStartX = useRef(0)
  const dragStartScrollLeft = useRef(0)
  const hasDragged = useRef(false)

  const updateScrollState = useCallback(() => {
    const el = tableContainerRef.current
    if (!el) return
    const { scrollLeft, scrollWidth, clientWidth } = el
    const overflow = scrollWidth > clientWidth + 4
    setHasOverflow(overflow)
    setCanScrollLeft(scrollLeft > 4)
    setCanScrollRight(scrollLeft + clientWidth < scrollWidth - 4)
    setTableScrollWidth(scrollWidth)

    if (floatingScrollRef.current && Math.abs(floatingScrollRef.current.scrollLeft - scrollLeft) > 2) {
      floatingScrollRef.current.scrollLeft = scrollLeft
    }
  }, [])


  // Rolar com a rodinha do mouse sobre o cabeçalho (thead): converte deltaY da rodinha em rolagem horizontal
  useEffect(() => {
    const thead = theadRef.current
    const tableContainer = tableContainerRef.current
    if (!thead || !tableContainer) return

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY !== 0) {
        e.preventDefault()
        tableContainer.scrollLeft += e.deltaY
        updateScrollState()
      }
    }

    thead.addEventListener('wheel', onWheel, { passive: false })
    return () => thead.removeEventListener('wheel', onWheel)
  }, [updateScrollState])

  // Rolar horizontalmente segurando Shift em qualquer parte da tabela
  useEffect(() => {
    const tableContainer = tableContainerRef.current
    if (!tableContainer) return

    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey && e.deltaY !== 0) {
        e.preventDefault()
        tableContainer.scrollLeft += e.deltaY
        updateScrollState()
      }
    }

    tableContainer.addEventListener('wheel', onWheel, { passive: false })
    return () => tableContainer.removeEventListener('wheel', onWheel)
  }, [updateScrollState])

  const scrollHorizontally = (delta: number) => {
    if (!tableContainerRef.current) return
    tableContainerRef.current.scrollBy({ left: delta, behavior: 'smooth' })
  }

  const handleMouseDown = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement
    if (target.closest('a') || target.closest('button') || target.closest('input') || target.closest('select')) {
      return
    }
    if (!tableContainerRef.current) return
    isDraggingRef.current = true
    setIsDragging(true)
    hasDragged.current = false
    dragStartX.current = e.clientX
    dragStartScrollLeft.current = tableContainerRef.current.scrollLeft
  }

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDraggingRef.current || !tableContainerRef.current) return
    const dx = e.clientX - dragStartX.current
    if (Math.abs(dx) > 3) {
      hasDragged.current = true
    }
    tableContainerRef.current.scrollLeft = dragStartScrollLeft.current - dx
    updateScrollState()
  }

  const handleMouseUpOrLeave = () => {
    if (isDraggingRef.current) {
      isDraggingRef.current = false
      setIsDragging(false)
    }
  }

  const handleClickCapture = (e: React.MouseEvent) => {
    if (hasDragged.current) {
      e.preventDefault()
      e.stopPropagation()
      hasDragged.current = false
    }
  }

  const handleFloatingScroll = () => {
    const floatEl = floatingScrollRef.current
    const tableEl = tableContainerRef.current
    if (!floatEl || !tableEl) return
    if (Math.abs(tableEl.scrollLeft - floatEl.scrollLeft) > 2) {
      tableEl.scrollLeft = floatEl.scrollLeft
      updateScrollState()
    }
  }

  // Estado do Modal de Nova OS / Orçamento
  const [modalOpen, setModalOpen]           = useState(false)
  const [newPlate, setNewPlate]             = useState('')
  const [newModel, setNewModel]             = useState('')
  const [newMileage, setNewMileage]         = useState('')
  const [newClientName, setNewClientName]   = useState('')
  const [newClientPhone, setNewClientPhone] = useState('')
  const [newClientDoc, setNewClientDoc]     = useState('')
  const [newClientCep, setNewClientCep]     = useState('')
  const [newClientAddress, setNewClientAddress] = useState('')
  const [cepLoading, setCepLoading]         = useState(false)
  const [newClientId, setNewClientId]       = useState<number | null>(null)
  const [newMecanicoId, setNewMecanicoId]   = useState<number | null>(null)
  const [newAuxiliarId, setNewAuxiliarId]   = useState<number | null>(null)
  const [newStatus, setNewStatus]           = useState<'quote' | 'open'>('open')
  const [createError, setCreateError]       = useState('')
  const [lookupLoading, setLookupLoading]   = useState(false)
  const [lookupFeedback, setLookupFeedback] = useState<string | null>(null)

  const handleCepSearch = async (cepInput: string) => {
    const clean = cepInput.replace(/\D/g, '')
    if (clean.length === 8) {
      setCepLoading(true)
      try {
        const res = await lookupCep(clean)
        if (res && res.formattedAddress) {
          setNewClientAddress(res.formattedAddress)
        }
      } catch (err) {
        console.error('Erro ao buscar CEP:', err)
      } finally {
        setCepLoading(false)
      }
    }
  }

  const { data: orders = [], isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['orders', tid, statusFilter, debouncedSearch],
    queryFn: () =>
      api.listOrders({
        status: statusFilter !== 'all' ? statusFilter : undefined,
        search: debouncedSearch || undefined,
      }),
    placeholderData: (prev) => prev,
    refetchInterval: 15_000,
  })

  const { data: mecanicos = [] } = useQuery<Mecanico[]>({
    queryKey: ['mecanicos', tid, 'ativos'],
    queryFn: () => oficinaApi.listMecanicos({ apenasAtivos: true, tenantId: tid }),
  })

  const triggerLookup = async (plateToSearch: string) => {
    const clean = plateToSearch.replace(/[-\s]/g, '').toUpperCase()
    if (clean.length !== 7 || !/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(clean)) return
    setLookupLoading(true)
    setLookupFeedback(null)
    try {
      const res = await api.lookupPlate(clean)
      if (res.found) {
        if (res.vehicle?.model) setNewModel(res.vehicle.model)
        if (res.vehicle?.mileage) setNewMileage(String(res.vehicle.mileage))
        if (res.client) {
          setNewClientId(res.client.id ?? null)
          if (res.client.name) setNewClientName(res.client.name)
          if (res.client.phone) setNewClientPhone(res.client.phone)
          if (res.client.document) setNewClientDoc(res.client.document)
          if (res.client.cep) setNewClientCep(formatCep(res.client.cep))
          if (res.client.address) setNewClientAddress(res.client.address)
        }
        setLookupFeedback('Cadastro localizado! Valide e confirme o telefone e nome do cliente para prosseguir.')
      } else {
        setNewClientId(null)
        setNewClientName('')
        setNewClientPhone('')
        setNewClientDoc('')
        setNewClientCep('')
        setNewClientAddress('')
        setNewModel('')
        setNewMileage('')
        setLookupFeedback('Novo veículo / cliente! Preencha a ficha cadastral abaixo.')
      }
    } catch {
      // silencioso
    } finally {
      setLookupLoading(false)
    }
  }

  const { mutate: handleDeleteOrder, isPending: deletingOrder } = useMutation({
    mutationFn: (id: string) => api.deleteOrder(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['orders'] })
      setOrderToDelete(null)
      setDeleteError('')
    },
    onError: (err: any) => {
      setDeleteError(err?.message || 'Erro ao excluir Ordem de Serviço.')
    },
  })

  const { mutate: handleCreate, isPending: creating } = useMutation({
    mutationFn: () => {
      const plate = newPlate.trim().toUpperCase()
      const model = newModel.trim()
      const mileage = parseInt(newMileage.replace(/\D/g, ''), 10) || 0
      const clientName = newClientName.trim()
      const clientPhone = newClientPhone.trim()
      const clientDoc = newClientDoc.trim()

      if (!plate) throw new Error('A placa do veículo é obrigatória')
      if (!model) throw new Error('O modelo do veículo é obrigatório')
      if (mileage < 0) throw new Error('Quilometragem inválida')
      if (!clientName) throw new Error('O Nome Completo do cliente é obrigatório')
      if (!clientPhone || clientPhone.replace(/\D/g, '').length < 8) {
        throw new Error('Informe um número de Telefone / WhatsApp válido (mínimo 8 dígitos)')
      }

      return api.createOrder(
        { plate, model, mileage },
        newStatus,
        {
          id: newClientId,
          name: clientName,
          phone: clientPhone,
          document: clientDoc || undefined,
          cep: newClientCep.trim() || undefined,
          address: newClientAddress.trim() || undefined,
        },
        newMecanicoId || undefined,
        newAuxiliarId || undefined
      )
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['orders'] })
      setModalOpen(false)
      setNewPlate('')
      setNewModel('')
      setNewMileage('')
      setNewClientName('')
      setNewClientPhone('')
      setNewClientDoc('')
      setNewClientCep('')
      setNewClientAddress('')
      setNewClientId(null)
      setNewMecanicoId(null)
      setNewAuxiliarId(null)
      setLookupFeedback(null)
      setCreateError('')
      navigate(`/orders/${created.id}`)
    },
    onError: (err: any) => {
      setCreateError(err.message || 'Erro ao criar ordem')
    },
  })

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return orders.filter((o) => {
      if (statusFilter !== 'all' && o.status !== statusFilter) return false
      if (mecanicoFilter !== 'all') {
        if (mecanicoFilter === 'sem_mecanico') {
          if (o.mecanicoId) return false
        } else {
          if (String(o.mecanicoId) !== mecanicoFilter && String(o.auxiliarId) !== mecanicoFilter) return false
        }
      }
      if (q) {
        return (
          o.vehicle.plate.toLowerCase().includes(q) ||
          o.vehicle.model.toLowerCase().includes(q) ||
          o.id.toLowerCase().includes(q) ||
          (o.client?.name && o.client.name.toLowerCase().includes(q)) ||
          (o.client?.phone && o.client.phone.includes(q)) ||
          (o.mecanicoNome && o.mecanicoNome.toLowerCase().includes(q)) ||
          (o.auxiliarNome && o.auxiliarNome.toLowerCase().includes(q))
        )
      }
      return true
    })
  }, [orders, search, statusFilter, mecanicoFilter])

  useEffect(() => {
    updateScrollState()
    const handleResize = () => updateScrollState()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [updateScrollState, filtered])

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Ordens de Serviço</h1>
          <p className="text-slate-400 text-sm mt-1">
            {filtered.length} de {orders.length} registros
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => refetch()}
            disabled={isFetching}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 rounded-xl text-sm font-medium text-slate-300 transition-colors disabled:opacity-50"
          >
            {isFetching ? 'Atualizando…' : '↻ Atualizar'}
          </button>
          <button
            onClick={() => {
              setCreateError('')
              setLookupFeedback(null)
              setNewPlate('')
              setNewModel('')
              setNewMileage('')
              setNewClientName('')
              setNewClientPhone('')
              setNewClientDoc('')
              setNewClientId(null)
              setNewStatus('open')
              setModalOpen(true)
            }}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-500 rounded-xl text-sm font-semibold text-white shadow-lg shadow-blue-900/30 transition-all flex items-center gap-2"
          >
            <span>+</span> Nova Ordem de Serviço
          </button>
        </div>
      </div>

      {/* Banner de atalho para Orçamentos */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-xl px-4 py-3 flex items-center justify-between flex-wrap gap-3 text-xs">
        <div className="flex items-center gap-2 text-slate-300">
          <span className="text-base">📋</span>
          <span>Precisa criar ou consultar propostas comerciais para aprovação do cliente?</span>
        </div>
        <Link
          to="/quotes"
          className="text-purple-400 hover:text-purple-300 font-semibold flex items-center gap-1.5 transition-colors"
        >
          <span>Ir para tela de Orçamentos</span>
          <span>→</span>
        </Link>
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-3">
        <input
          type="text"
          placeholder="Buscar por placa, modelo, cliente ou telefone…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="flex-1 bg-slate-800 border border-slate-700 text-white placeholder-slate-500 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
        />

        <select
          value={mecanicoFilter}
          onChange={(e) => setMecanicoFilter(e.target.value)}
          className="bg-slate-800 border border-slate-700 text-slate-300 rounded-xl px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
        >
          <option value="all">🔧 Todos os Mecânicos</option>
          <option value="sem_mecanico">Sem Mecânico Atribuído</option>
          {mecanicos.filter((m) => m.ativo).map((m) => (
            <option key={m.id} value={m.id}>
              🔧 {m.nome} {m.apelido ? `(${m.apelido})` : ''}
            </option>
          ))}
        </select>

        <div className="flex gap-1 bg-slate-800 rounded-xl p-1 overflow-x-auto">
          {STATUS_TABS.map(({ key, label }) => (
            <button
              key={key}
              onClick={() => setStatus(key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors ${
                statusFilter === key
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Table */}
      {isLoading ? (
        <div className="py-32 text-center text-slate-500">
          <div className="inline-block animate-spin w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full mb-3" />
          <p>Carregando ordens de serviço…</p>
        </div>
      ) : isError ? (
        <div className="py-32 text-center">
          <p className="text-red-400 mb-4">Erro ao carregar ordens de serviço.</p>
          <button onClick={() => refetch()} className="px-4 py-2 bg-blue-600 hover:bg-blue-500 rounded-lg text-sm font-medium text-white transition-colors">
            Tentar novamente
          </button>
        </div>
      ) : (
        <div className="bg-slate-900 rounded-2xl border border-slate-800 relative">
          {filtered.length === 0 ? (
            <div className="py-20 text-center text-slate-500">
              Nenhum registro encontrado para os filtros aplicados.
            </div>
          ) : (
            <>
              <div
                ref={tableContainerRef}
                onScroll={updateScrollState}
                onMouseDown={handleMouseDown}
                onMouseMove={handleMouseMove}
                onMouseUp={handleMouseUpOrLeave}
                onMouseLeave={handleMouseUpOrLeave}
                onClickCapture={handleClickCapture}
                className={`overflow-x-auto rounded-t-2xl ${
                  isDragging ? 'cursor-grabbing select-none' : hasOverflow ? 'cursor-grab' : ''
                }`}
              >
                <table className="w-full text-sm">
                  <thead ref={theadRef}>
                    <tr
                      className="text-left text-xs font-semibold text-slate-400 uppercase tracking-wider border-b border-slate-800 bg-slate-900/90 select-none cursor-ew-resize"
                      title="Gire a rodinha do mouse aqui para rolar horizontalmente"
                    >
                      <th className="px-3.5 py-3 whitespace-nowrap">Registro</th>
                      <th className="px-3.5 py-3 min-w-[150px]">Placa / Cliente</th>
                      <th className="px-3.5 py-3 min-w-[120px]">Modelo</th>
                      <th className="px-3.5 py-3 whitespace-nowrap">Mecânico / Técnico</th>
                      <th className="px-3.5 py-3 whitespace-nowrap">Km</th>
                      <th className="px-3.5 py-3 whitespace-nowrap">Status</th>
                      <th className="px-3.5 py-3 text-right whitespace-nowrap">Total</th>
                      <th className="px-3.5 py-3 whitespace-nowrap">Data</th>
                      <th className="px-3.5 py-3 text-right whitespace-nowrap"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {filtered.map((o: Order) => (
                      <tr key={o.id} className="hover:bg-slate-800/40 transition-colors">
                        <td className="px-3.5 py-3 font-mono text-slate-400 text-xs whitespace-nowrap">
                          #{o.id.split('-')[0].toUpperCase()}
                        </td>
                        <td className="px-3.5 py-3">
                          <div className="font-bold text-white tracking-wide">{o.vehicle.plate}</div>
                          {o.client?.name ? (
                            <div className="text-xs text-slate-300 font-medium truncate max-w-[180px]" title={o.client.name}>
                              👤 {o.client.name}
                            </div>
                          ) : (
                            <div className="text-xs text-slate-500 italic">Cliente s/ cadastro</div>
                          )}
                          {o.client?.phone && (
                            <div className="text-[11px] text-slate-400 font-mono">
                              📞 {o.client.phone}
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-3 text-slate-300 max-w-[150px] truncate" title={o.vehicle.model}>
                          {o.vehicle.model}
                        </td>
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <div className="flex flex-col gap-1">
                            {o.mecanicoNome ? (
                              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg text-xs font-semibold bg-slate-800 text-slate-200 border border-slate-700/80">
                                <Wrench className="w-3 h-3 text-blue-400" />
                                <span>{o.mecanicoNome}</span>
                              </span>
                            ) : (
                              <span className="text-xs text-slate-500 italic">Não atribuído</span>
                            )}
                            {o.auxiliarNome && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-amber-300 font-medium">
                                <span>🤝</span>
                                <span>Aux: {o.auxiliarNome}</span>
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3.5 py-3 text-slate-400 whitespace-nowrap">
                          {o.vehicle.mileage.toLocaleString('pt-BR')}
                        </td>
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <StatusBadge status={o.status} />
                            {o.vendaControle && (
                              <span className="text-[10px] bg-emerald-950/60 text-emerald-400 border border-emerald-800/60 px-1.5 py-0.5 rounded font-mono" title={`Venda #${o.vendaControle}`}>
                                PDV #{o.vendaControle.slice(-4)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3.5 py-3 text-right font-semibold text-green-400 whitespace-nowrap">
                          {currency(o.totalAmount)}
                        </td>
                        <td className="px-3.5 py-3 text-slate-400 whitespace-nowrap text-xs">
                          {fmtDate(o.createdAt)}
                        </td>
                        <td className="px-3.5 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <Link
                              to={`/orders/${o.id}`}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-600/10 text-blue-400 hover:bg-blue-600/20 hover:text-blue-300 transition-colors"
                            >
                              <span>Ver</span>
                              <span>→</span>
                            </Link>
                            {canDeleteOrder && !o.vendaControle && (
                              <button
                                type="button"
                                onClick={() => {
                                  setDeleteError('')
                                  setOrderToDelete(o)
                                }}
                                title="Excluir OS / Orçamento"
                                className="inline-flex items-center justify-center p-1.5 rounded-lg text-xs font-semibold bg-red-600/10 text-red-400 hover:bg-red-600/20 hover:text-red-300 transition-colors"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Barra de rolagem flutuante sincronizada (Sticky no rodapé da janela) */}
              {hasOverflow && (
                <div className="sticky bottom-0 z-20 bg-slate-900/95 backdrop-blur-md border-t border-slate-800 px-4 py-2.5 flex items-center justify-between rounded-b-2xl shadow-2xl">
                  <div className="flex items-center gap-2 text-xs text-slate-300">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-500/10 text-blue-400 border border-blue-500/20 font-semibold text-[11px]">
                      <ArrowLeftRight className="w-3 h-3" />
                      Navegação lateral
                    </span>
                    <span className="hidden sm:inline text-slate-400 text-xs">
                      Role com a <strong>rodinha no cabeçalho</strong>, segure <strong>Shift + Scroll</strong> ou use as setas
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => scrollHorizontally(-260)}
                      disabled={!canScrollLeft}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-25 disabled:cursor-not-allowed text-slate-200 transition-colors border border-slate-700/60"
                      title="Rolar colunas para a esquerda"
                    >
                      <ChevronLeft className="w-4 h-4" />
                    </button>

                    {/* Mini barra de rolagem sincronizada */}
                    <div
                      ref={floatingScrollRef}
                      onScroll={handleFloatingScroll}
                      className="w-32 sm:w-56 h-3 bg-slate-800 rounded-full overflow-x-auto overflow-y-hidden cursor-pointer border border-slate-700/50"
                      title="Arraste para rolar horizontalmente"
                    >
                      <div
                        style={{
                          width: `${tableScrollWidth}px`,
                          height: 1,
                        }}
                      />
                    </div>

                    <button
                      type="button"
                      onClick={() => scrollHorizontally(260)}
                      disabled={!canScrollRight}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-25 disabled:cursor-not-allowed text-slate-200 transition-colors border border-slate-700/60"
                      title="Rolar colunas para a direita"
                    >
                      <ChevronRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Modal — Criar Novo Orçamento ou OS */}
      {modalOpen && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 px-4 py-6 overflow-y-auto">
          <div className="bg-slate-900 rounded-2xl border border-slate-700 p-6 w-full max-w-lg shadow-2xl my-auto">
            <div className="flex items-center justify-between mb-1">
              <h2 className="text-xl font-bold text-white">Novo Atendimento</h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="text-slate-400 hover:text-white text-lg px-2"
              >
                ✕
              </button>
            </div>
            <p className="text-slate-400 text-xs mb-4">
              Identifique o veículo e registre ou valide obrigatoriamente os dados de contato do cliente logo no arranque do atendimento.
            </p>

            {createError && (
              <div className="bg-red-950/50 border border-red-800 rounded-xl px-4 py-2.5 text-red-300 text-xs mb-4">
                {createError}
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault()
                handleCreate()
              }}
              className="space-y-4"
            >
              {/* Seleção do Tipo */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-2 uppercase tracking-wider">
                  Tipo de Atendimento
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setNewStatus('quote')}
                    className={`py-2.5 px-3 rounded-xl border text-center transition-all flex flex-col items-center justify-center gap-1 ${
                      newStatus === 'quote'
                        ? 'border-purple-500 bg-purple-950/40 text-purple-200 ring-2 ring-purple-500/30'
                        : 'border-slate-800 bg-slate-800/40 text-slate-400 hover:bg-slate-800 hover:text-white'
                    }`}
                  >
                    <span className="text-lg">📋</span>
                    <span className="text-xs font-bold">Orçamento</span>
                    <span className="text-[10px] text-slate-500">Para aprovação posterior</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setNewStatus('open')}
                    className={`py-2.5 px-3 rounded-xl border text-center transition-all flex flex-col items-center justify-center gap-1 ${
                      newStatus === 'open'
                        ? 'border-blue-500 bg-blue-950/40 text-blue-200 ring-2 ring-blue-500/30'
                        : 'border-slate-800 bg-slate-800/40 text-slate-400 hover:bg-slate-800 hover:text-white'
                    }`}
                  >
                    <span className="text-lg">🔧</span>
                    <span className="text-xs font-bold">Ordem de Serviço</span>
                    <span className="text-[10px] text-slate-500">Execução imediata</span>
                  </button>
                </div>
              </div>

              {/* Placa do Veículo com Consulta Automática */}
              <div className="bg-slate-800/40 border border-slate-700/60 rounded-xl p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-200">
                    Placa do Veículo *
                  </label>
                  {lookupLoading && (
                    <span className="text-[11px] text-blue-400 animate-pulse">
                      🔍 Consultando placa…
                    </span>
                  )}
                </div>

                <div className="flex gap-2">
                  <input
                    type="text"
                    maxLength={8}
                    placeholder="Ex: ABC1D23"
                    value={newPlate}
                    onChange={(e) => {
                      const v = e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '')
                      setNewPlate(v)
                      const clean = v.replace(/[-\s]/g, '')
                      if (clean.length === 7) {
                        triggerLookup(v)
                      } else if (clean.length < 7 && newClientId) {
                        setNewClientId(null)
                        setNewClientName('')
                        setNewClientPhone('')
                        setNewClientDoc('')
                        setNewModel('')
                        setNewMileage('')
                        setLookupFeedback(null)
                      }
                    }}
                    onBlur={() => {
                      const clean = newPlate.replace(/[-\s]/g, '')
                      if (clean.length === 7) {
                        triggerLookup(newPlate)
                      }
                    }}
                    className="flex-1 bg-slate-800 border border-slate-700 text-white font-mono uppercase text-base rounded-xl px-4 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => triggerLookup(newPlate)}
                    disabled={lookupLoading || newPlate.replace(/[-\s]/g, '').length !== 7}
                    className="px-3.5 py-2 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-xs font-medium text-slate-200 rounded-xl transition-colors shrink-0"
                  >
                    🔍 Buscar
                  </button>
                </div>

                {lookupFeedback && (
                  <div className={`text-xs px-3 py-2 rounded-lg flex items-center gap-2 ${
                    newClientId || lookupFeedback.includes('localizado')
                      ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/50'
                      : 'bg-blue-950/60 text-blue-300 border border-blue-800/50'
                  }`}>
                    <span>{newClientId ? '✅' : 'ℹ️'}</span>
                    <span>{lookupFeedback}</span>
                  </div>
                )}
              </div>

              {/* Seção Dados do Cliente (Obrigatórios) */}
              <div className="bg-slate-800/40 border border-slate-700/60 rounded-xl p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold uppercase text-slate-300 tracking-wider flex items-center gap-1.5">
                    <span>👤</span> Contato do Cliente (Obrigatório)
                  </h3>
                  {newClientId && (
                    <span className="text-[10px] bg-emerald-900/60 text-emerald-300 border border-emerald-700/50 px-2 py-0.5 rounded-full font-mono">
                      Cliente #{newClientId}
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Nome Completo do Cliente *
                    </label>
                    <input
                      type="text"
                      placeholder="Ex: João da Silva Santos"
                      value={newClientName}
                      onChange={(e) => setNewClientName(e.target.value)}
                      className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Telefone / WhatsApp *
                    </label>
                    <input
                      type="text"
                      placeholder="Ex: (31) 98888-7777"
                      value={newClientPhone}
                      onChange={(e) => setNewClientPhone(e.target.value)}
                      className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-400 mb-1">
                      CPF / CNPJ <span className="text-[10px] text-slate-500">(opcional)</span>
                    </label>
                    <input
                      type="text"
                      placeholder="Ex: 000.000.000-00"
                      value={newClientDoc}
                      onChange={(e) => setNewClientDoc(e.target.value)}
                      className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-medium text-slate-300">
                        CEP {newStatus === 'quote' && <span className="text-[10px] text-purple-400 font-semibold">(Obrigatório p/ aprovação)</span>}
                      </label>
                      {cepLoading && (
                        <span className="text-[10px] text-blue-400 animate-pulse">Buscando endereço…</span>
                      )}
                    </div>
                    <div className="relative flex items-center">
                      <input
                        type="text"
                        maxLength={9}
                        placeholder="Ex: 30140-071"
                        value={newClientCep}
                        onChange={(e) => {
                          const v = formatCep(e.target.value)
                          setNewClientCep(v)
                          if (v.replace(/\D/g, '').length === 8) {
                            handleCepSearch(v)
                          }
                        }}
                        onBlur={() => handleCepSearch(newClientCep)}
                        className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                      />
                      <button
                        type="button"
                        onClick={() => handleCepSearch(newClientCep)}
                        disabled={cepLoading || newClientCep.replace(/\D/g, '').length !== 8}
                        className="absolute right-2 px-2 py-1 text-[11px] bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-slate-200 rounded-lg transition-colors"
                        title="Buscar endereço pelo CEP no ViaCEP"
                      >
                        🔍 Buscar
                      </button>
                    </div>
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Endereço Completo {newStatus === 'quote' && <span className="text-[10px] text-purple-400 font-semibold">(Obrigatório p/ aprovação)</span>}
                    </label>
                    <input
                      type="text"
                      placeholder="Ex: Rua das Flores, 123, Bairro Centro - Belo Horizonte/MG"
                      value={newClientAddress}
                      onChange={(e) => setNewClientAddress(e.target.value)}
                      className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>
              </div>

              {/* Seção Dados do Veículo */}
              <div className="bg-slate-800/40 border border-slate-700/60 rounded-xl p-3.5 space-y-3">
                <h3 className="text-xs font-bold uppercase text-slate-300 tracking-wider flex items-center gap-1.5">
                  <span>🚗</span> Dados do Veículo
                </h3>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Modelo do Veículo *
                    </label>
                    <input
                      type="text"
                      placeholder="Ex: Honda Civic 2.0 EXL"
                      value={newModel}
                      onChange={(e) => setNewModel(e.target.value)}
                      className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Quilometragem (Km) *
                    </label>
                    <input
                      type="number"
                      min="0"
                      placeholder="Ex: 45000"
                      value={newMileage}
                      onChange={(e) => setNewMileage(e.target.value)}
                      className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      required
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Mecânico / Técnico Responsável (Opcional)
                    </label>
                    <select
                      value={newMecanicoId ?? ''}
                      onChange={(e) => setNewMecanicoId(e.target.value ? Number(e.target.value) : null)}
                      className="w-full bg-slate-800 border border-slate-700 text-white rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      <option value="">Atribuir depois / Geral da Oficina</option>
                      {mecanicos.filter((m) => m.ativo).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.nome} {m.apelido ? `(${m.apelido})` : ''} {m.is_auxiliar ? '• [Auxiliar]' : '• [Titular]'}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-amber-300 mb-1 flex items-center gap-1.5">
                      <span>🤝</span>
                      <span>Auxiliar de Mecânico (Opcional)</span>
                    </label>
                    <select
                      value={newAuxiliarId ?? ''}
                      onChange={(e) => setNewAuxiliarId(e.target.value ? Number(e.target.value) : null)}
                      className="w-full bg-slate-800 border border-slate-700 text-amber-200 rounded-xl px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    >
                      <option value="">Nenhum auxiliar escalado</option>
                      {mecanicos.filter((m) => m.ativo).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.nome} {m.apelido ? `(${m.apelido})` : ''} {m.is_auxiliar ? '★ [Auxiliar]' : '• [Mecânico]'}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-700 text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className={`flex-1 py-2.5 rounded-xl text-white text-sm font-semibold disabled:opacity-50 transition-colors shadow-lg ${
                    newStatus === 'quote'
                      ? 'bg-purple-600 hover:bg-purple-500 shadow-purple-950/40'
                      : 'bg-blue-600 hover:bg-blue-500 shadow-blue-950/40'
                  }`}
                >
                  {creating
                    ? 'Salvando…'
                    : newStatus === 'quote'
                    ? 'Criar Orçamento'
                    : 'Criar Ordem de Serviço'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Modal — Confirmar Exclusão de OS / Orçamento */}
      {orderToDelete && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 px-4">
          <div className="bg-slate-900 rounded-2xl border border-red-900/50 p-6 w-full max-w-md shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-white">
                  Excluir {orderToDelete.status === 'quote' ? 'Orçamento' : 'Ordem de Serviço'}
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Ação definitiva para limpeza de registros em aberto ou duplicados.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOrderToDelete(null)}
                className="text-slate-400 hover:text-white text-lg leading-none px-1"
              >
                ✕
              </button>
            </div>

            <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-3.5 space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-400">Registro:</span>
                <span className="font-mono font-semibold text-white">
                  #{orderToDelete.id.split('-')[0].toUpperCase()}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Placa / Veículo:</span>
                <span className="font-semibold text-white">
                  {orderToDelete.vehicle.plate} — {orderToDelete.vehicle.model}
                </span>
              </div>
              {orderToDelete.client?.name && (
                <div className="flex justify-between">
                  <span className="text-slate-400">Cliente:</span>
                  <span className="text-slate-200">{orderToDelete.client.name}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-400">Valor:</span>
                <span className="font-semibold text-emerald-400">{currency(orderToDelete.totalAmount)}</span>
              </div>
            </div>

            {deleteError && (
              <div className="bg-red-950/50 border border-red-800 rounded-xl px-3.5 py-2 text-red-300 text-xs">
                {deleteError}
              </div>
            )}

            <p className="text-xs text-amber-300/90 bg-amber-950/30 border border-amber-900/40 rounded-xl px-3.5 py-2.5">
              Esta ação removerá permanentemente este lançamento e seus itens da fila de atendimentos ativos.
            </p>

            <div className="flex gap-3 pt-1">
              <button
                type="button"
                onClick={() => setOrderToDelete(null)}
                disabled={deletingOrder}
                className="flex-1 py-2.5 rounded-xl border border-slate-700 text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => handleDeleteOrder(orderToDelete.id)}
                disabled={deletingOrder}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold disabled:opacity-50 transition-colors"
              >
                {deletingOrder ? 'Excluindo…' : 'Confirmar Exclusão'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
